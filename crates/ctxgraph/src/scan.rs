//! Conversation list cache (sessions table), live status, health notices.

use crate::agents::scan_agents;
use crate::db::{self, RowExt};
use crate::error::Res;
use crate::procs::live_sessions;
use crate::transcript::{Meta, find_transcript, iter_transcripts, parse_meta};
use crate::util::{self, one_line};
use rusqlite::{Connection, params};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn scan(con: &Connection) -> Res<i64> {
    let cached: HashMap<String, db::Row> = db::query(con, "SELECT * FROM sessions", [])?
        .into_iter()
        .filter_map(|r| r.s("path").map(|p| (p, r)))
        .collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut changed = 0;
    for f in iter_transcripts() {
        let p = util::path_str(&f);
        seen.insert(p.clone());
        let Ok(st) = std::fs::metadata(&f) else { continue };
        let (mt, size) = (util::mtime(&st), st.len() as i64);
        let old = cached.get(&p);
        if let Some(old) = old {
            if old.f("mtime") == Some(mt) && old.i("size") == size {
                continue;
            }
        }
        let prev = old.filter(|o| size >= o.i("parsed_offset")).map(|o| Meta {
            cwd: o.s("cwd"),
            agent_name: o.s("agent_name"),
            ai_title: o.s("ai_title"),
            first_prompt: o.s("first_prompt"),
            last_prompt: o.s("last_prompt"),
            n_prompts: o.i("n_prompts"),
            parsed_offset: o.i("parsed_offset"),
        });
        let Ok(m) = parse_meta(&f, prev) else { continue };
        let stem = f.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        con.execute(
            "INSERT OR REPLACE INTO sessions(path, session_id, cwd, agent_name, ai_title, first_prompt, \
             last_prompt, n_prompts, mtime, size, parsed_offset) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            params![
                p,
                stem,
                m.cwd,
                m.agent_name,
                m.ai_title,
                m.first_prompt.as_deref().filter(|s| !s.is_empty()).map(|s| one_line(s, 400)),
                m.last_prompt.as_deref().filter(|s| !s.is_empty()).map(|s| one_line(s, 400)),
                m.n_prompts,
                mt,
                size,
                m.parsed_offset
            ],
        )?;
        changed += 1;
    }
    for p in cached.keys().filter(|p| !seen.contains(*p)) {
        con.execute("DELETE FROM sessions WHERE path=?", [p])?;
    }
    let live = live_sessions();
    con.execute("UPDATE sessions SET live_status=NULL, live_name=NULL WHERE live_status IS NOT NULL", [])?;
    for (sid, s) in &live {
        let status = if util::truthy(s.get("status")) { db::sql(s.get("status")) } else { "idle".to_string().into() };
        con.execute(
            "UPDATE sessions SET live_status=?, live_name=? WHERE session_id=?",
            params![status, db::sql(s.get("name")), sid],
        )?;
    }
    // follow a node whose transcript moved (folder renamed …)
    for n in db::query(con, "SELECT session_id, transcript_path FROM nodes", [])? {
        let tp = n.s("transcript_path").filter(|s| !s.is_empty()).unwrap_or_else(|| "/nonexistent".into());
        if !Path::new(&tp).is_file() {
            let sid = n.s("session_id").unwrap_or_default();
            if let Some(t) = find_transcript(&sid) {
                con.execute("UPDATE nodes SET transcript_path=? WHERE session_id=?", params![util::path_str(&t), sid])?;
            }
        }
    }
    scan_agents(con)?;
    let health = scan_health(con)?;
    set_health(con, "health_scan", health.as_deref());
    Ok(changed)
}

pub fn scan_if_needed(con: &Connection) -> Res<()> {
    let n: i64 = con.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?;
    if n == 0 {
        scan(con)?;
    }
    Ok(())
}

/// A breakage notice for the app (settings.health_*). Written only when it changes.
pub fn set_health(con: &Connection, key: &str, msg: Option<&str>) {
    let cur = db::query_one(con, "SELECT value FROM settings WHERE key=?", [key])
        .ok()
        .flatten()
        .and_then(|r| r.s("value"))
        .unwrap_or_default();
    if cur != msg.unwrap_or("") {
        let _ = con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES(?,?)", params![key, msg.unwrap_or("")]);
    }
}

/// If recent transcripts hardly yield any conversation text, the format changed
fn scan_health(con: &Connection) -> Res<Option<String>> {
    let rows = db::query(con, "SELECT n_prompts, first_prompt FROM sessions WHERE size > 4096 ORDER BY mtime DESC LIMIT 40", [])?;
    let bad = rows.iter().filter(|r| r.i("n_prompts") == 0 && !r.t("first_prompt")).count();
    let n = rows.len();
    if n >= 5 && bad as f64 >= 0.8 * n as f64 {
        return Ok(Some(tr!(
            format!(
                "최근 대화 기록 {n}개 중 {bad}개에서 대화 내용을 못 찾았어요 — \
                 Claude Code 기록 형식이 바뀐 것 같아요. CtxGraph 업데이트를 확인해 주세요"
            ),
            format!(
                "No conversation content found in {bad} of the {n} most recent transcripts — \
                 the Claude Code transcript format may have changed. Check for a CtxGraph update"
            )
        )));
    }
    Ok(None)
}

