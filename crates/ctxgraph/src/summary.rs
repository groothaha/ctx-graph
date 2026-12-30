//! Summaries: when a node with outgoing links finishes a turn (Stop hook) a summary job is scheduled. The job
//! waits until the transcript is quiet and the cooldown passed, then updates the summary (previous summary +
//! what happened since).

use crate::db::{self, RowExt, node, setting, targets_of, title_of};
use crate::error::{Error, Res};
use crate::models::call_model;
use crate::paths;
use crate::procs::spawn_self;
use crate::transcript::{find_transcript, last_timestamp, read_messages, render_messages};
use crate::util::{self, cprefix, log, one_line, short_path, strip};
use chrono::{Datelike, Local, NaiveDateTime};
use rusqlite::{Connection, params};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

const COOLDOWN: f64 = 120.0; // minimum gap between two summaries of the same conversation
const QUIET: f64 = 20.0; // the transcript must be this quiet before summarizing
pub const JOB_MAX_WAIT: f64 = 1800.0; // a scheduled job waits at most this long, then summarizes anyway
const TRANSCRIPT_BUDGET: usize = 60_000; // characters of transcript given to the summarizer

pub fn build_summary_prompt(title: &str, cwd: &str, prev: Option<&str>, convo: &str) -> String {
    let prev = prev.filter(|p| !p.is_empty());
    if !crate::i18n::is_ko() {
        let intro = match prev {
            Some(prev) => format!(
                "Below are this conversation's previous summary and what happened since. \
                 Update the previous summary with the new content: replace reversed decisions with the new ones, \
                 and move finished work into 'Current state'.\n\n\
                 <previous_summary>\n{prev}\n</previous_summary>\n\n<new_messages>\n{convo}\n</new_messages>"
            ),
            None => format!("Below is this conversation's transcript.\n\n<transcript>\n{convo}\n</transcript>"),
        };
        return format!(
            "Conversation title: {title}\nWorking folder: {cwd}\n[U]=user, [A]=Claude\n\n{intro}\n\n\
             Output in English, exactly in this format.\n\
             <summary>\n\
             - Goal: what this conversation is trying to do\n\
             - Decisions & conclusions: what has been settled so far (include supporting numbers)\n\
             - Current state: how far it has got\n\
             - Open work & questions:\n\
             - Key files, paths, commands:\n\
             </summary>\n\
             <delta>2–4 lines on what changed since the previous summary. Leave empty if there was no previous summary or nothing changed</delta>\n\
             Rules: summary under 1500 characters. Write 'none' for items with nothing to report. Facts only, no guessing."
        );
    }
    let intro = match prev {
        Some(prev) => format!(
            "아래는 이 대화의 이전 요약과, 그 이후 새로 진행된 부분이다. \
             이전 요약을 새 내용으로 갱신해라. 뒤집힌 결정은 새 결정으로 바꾸고, 끝난 일은 '현재 상태'로 옮겨라.\n\n\
             <previous_summary>\n{prev}\n</previous_summary>\n\n<new_messages>\n{convo}\n</new_messages>"
        ),
        None => format!("아래는 이 대화의 기록이다.\n\n<transcript>\n{convo}\n</transcript>"),
    };
    format!(
        "대화 제목: {title}\n작업 폴더: {cwd}\n[U]=사용자, [A]=Claude\n\n{intro}\n\n\
         다음 형식 그대로 한국어로 출력해라.\n\
         <summary>\n\
         - 목표: 이 대화가 하려는 일\n\
         - 결정·결론: 지금까지 정해진 것 (근거 수치가 있으면 포함)\n\
         - 현재 상태: 어디까지 됐는지\n\
         - 남은 일·열린 질문:\n\
         - 중요한 파일·경로·명령:\n\
         </summary>\n\
         <delta>이전 요약 대비 새로 바뀐 점 2~4줄. 이전 요약이 없거나 바뀐 게 없으면 비워 둘 것</delta>\n\
         규칙: summary 는 1500자 이내. 해당 내용이 없는 항목은 '없음'. 사실만 쓰고 추측하지 말 것."
    )
}

fn tag(text: &str, name: &str) -> Option<String> {
    let re = regex::Regex::new(&format!(r"(?s)<{name}>(.*?)</{name}>")).ok()?;
    re.captures(text).map(|c| strip(&c[1]).to_string())
}

/// Move summary records from before summary_runs existed out of ctxgraph.log (the log has no year: this year)
pub fn backfill_summary_runs(con: &Connection) {
    let Ok(bytes) = std::fs::read(paths::log_path()) else { return };
    let text = String::from_utf8_lossy(&bytes);
    let re = regex::Regex::new(
        r"^(\d\d-\d\d \d\d:\d\d:\d\d) (summarized (\w+) v\d+ \(\d+ msgs, (\w+)(?:, ([^)]+))?\)|summarize failed (\w+):)",
    )
    .expect("regex");
    let year = Local::now().year();
    let now = util::now();
    let parse = |y: i32, md: &str| NaiveDateTime::parse_from_str(&format!("{y}-{md}"), "%Y-%m-%d %H:%M:%S").ok().and_then(|t| util::local_ts(&t));
    for ln in util::str_splitlines(&text) {
        let Some(m) = re.captures(ln) else { continue };
        let Some(mut at) = parse(year, &m[1]) else { continue };
        if at > now + 86400.0 {
            match parse(year - 1, &m[1]) {
                Some(a) => at = a,
                None => continue,
            }
        }
        let ok = m.get(3).is_some();
        let sid = m.get(3).or(m.get(6)).map(|x| x.as_str().to_string());
        let model = ok.then(|| m.get(5).map(|x| x.as_str().to_string()).unwrap_or_else(|| "claude-haiku".into()));
        let incremental = ok.then(|| (m.get(4).map(|x| x.as_str()) == Some("incr")) as i64);
        let _ = con.execute(
            "INSERT INTO summary_runs(at, sid, model, ok, incremental) VALUES(?,?,?,?,?)",
            params![at, sid, model, ok as i64, incremental],
        );
    }
}

fn record_run(con: &Connection, sid: &str, ok: bool, t0: f64, prompt: &str, out: Option<&str>, incremental: bool) {
    let model = setting(con, "summary_model").unwrap_or_default();
    let r = con.execute(
        "INSERT INTO summary_runs(at, sid, model, ok, secs, in_chars, out_chars, incremental) VALUES(?,?,?,?,?,?,?,?)",
        params![
            util::now(),
            sid,
            model,
            ok as i64,
            util::now() - t0,
            util::clen(prompt) as i64,
            util::clen(out.unwrap_or("")) as i64,
            incremental as i64
        ],
    );
    if let Err(e) = r {
        log(&format!("record_run error: {e:?}"));
    }
}

pub fn usage(con: &Connection) -> Res<Map<String, Value>> {
    let now = util::now();
    let day0 = Local::now().date_naive().and_hms_opt(0, 0, 0).and_then(|t| util::local_ts(&t)).unwrap_or(0.0);
    let (mut today, mut week, mut month, mut failed) = (0i64, 0i64, 0i64, 0i64);
    let mut by_model = Map::new();
    let mut last_at = Value::Null;
    for r in db::query(con, "SELECT at, ok, model FROM summary_runs WHERE at > ? ORDER BY at", [now - 30.0 * 86400.0])? {
        let at = r.f("at").unwrap_or(0.0);
        month += 1;
        if at >= now - 7.0 * 86400.0 {
            week += 1;
            if !r.t("ok") {
                failed += 1;
            }
            let k = r.s("model").filter(|s| !s.is_empty()).unwrap_or_else(|| "?".into());
            let c = by_model.get(&k).and_then(Value::as_i64).unwrap_or(0);
            by_model.insert(k, json!(c + 1));
        }
        if at >= day0 {
            today += 1;
        }
        last_at = r.get("at").cloned().unwrap_or(Value::Null);
    }
    let mut out = Map::new();
    out.insert("today".into(), json!(today));
    out.insert("week".into(), json!(week));
    out.insert("month".into(), json!(month));
    out.insert("failed_week".into(), json!(failed));
    out.insert("by_model".into(), Value::Object(by_model));
    out.insert("last_at".into(), last_at);
    out.insert("summary_model".into(), json!(setting(con, "summary_model")?));
    Ok(out)
}

pub fn summarize(con: &Connection, sid: &str, force: bool) -> Res<bool> {
    if node(con, sid)?.is_none() {
        return Err(Error::Exit(format!("노드가 아님: {sid}")));
    }
    std::fs::create_dir_all(paths::lock_dir())?;
    let lock = std::fs::File::create(paths::lock_dir().join(format!("{sid}.lock")))?;
    lock.lock()?; // never summarize the same conversation twice at once
    let n = node(con, sid)?.ok_or_else(|| Error::Exit(format!("노드가 아님: {sid}")))?;
    let mut path = PathBuf::from(n.s("transcript_path").filter(|s| !s.is_empty()).unwrap_or_else(|| "/nonexistent".into()));
    if !path.is_file() {
        match find_transcript(sid) {
            None => {
                con.execute(
                    "UPDATE nodes SET summary_error=? WHERE session_id=?",
                    params![tr!("대화 기록 파일 없음", "transcript file not found"), sid],
                )?;
                return Ok(false);
            }
            Some(t) => {
                con.execute("UPDATE nodes SET transcript_path=? WHERE session_id=?", params![util::path_str(&t), sid])?;
                path = t;
            }
        }
    }
    let size = std::fs::metadata(&path)?.len() as i64;
    let version = n.i("summary_version");
    let src_size = n.i("summary_src_size");
    if !force && version != 0 && size <= src_size {
        return Ok(false);
    }
    let incremental = n.t("summary") && !force && src_size <= size;
    let (msgs, end) = read_messages(&path, if incremental { src_size } else { 0 })?;
    if incremental && msgs.is_empty() {
        // the new lines hold no conversation text → the summary is still current
        con.execute(
            "UPDATE nodes SET summary_src_size=?, summary_src_at=COALESCE(?, summary_src_at) WHERE session_id=?",
            params![end, last_timestamp(&path, end), sid],
        )?;
        return Ok(false);
    }
    if msgs.is_empty() {
        con.execute(
            "UPDATE nodes SET summary_error=? WHERE session_id=?",
            params![tr!("요약할 메시지가 없음", "no messages to summarize"), sid],
        )?;
        return Ok(false);
    }
    let title = title_of(con, sid, None)?;
    let prev = if incremental { n.s("summary") } else { None };
    let prompt = build_summary_prompt(&title, &short_path(n.s("cwd").as_deref()), prev.as_deref(), &render_messages(&msgs, TRANSCRIPT_BUDGET));
    con.execute("UPDATE nodes SET summarizing_at=? WHERE session_id=?", params![util::now(), sid])?;
    let t0 = util::now();
    let mut out: Option<String> = None;
    let res = match call_model(&prompt, con) {
        Err(e) => Err(e),
        Ok(o) => {
            out = Some(o);
            store(con, sid, &n, &path, end, msgs.len(), incremental, out.as_deref().unwrap_or(""))
        }
    };
    match res {
        Ok(()) => {
            record_run(con, sid, true, t0, &prompt, out.as_deref(), incremental);
            Ok(true)
        }
        Err(e) => {
            let msg = e.to_string();
            con.execute(
                "UPDATE nodes SET summary_error=?, summarizing_at=NULL WHERE session_id=?",
                params![cprefix(&msg, 500), sid],
            )?;
            log(&format!("summarize failed {}: {msg}", cprefix(sid, 8)));
            record_run(con, sid, false, t0, &prompt, out.as_deref(), incremental);
            Ok(false)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn store(con: &Connection, sid: &str, n: &db::Row, path: &Path, end: i64, n_msgs: usize, incremental: bool, out: &str) -> Res<()> {
    let Some(summary) = tag(out, "summary").filter(|s| !s.is_empty()) else {
        return Err(Error::Runtime(format!("{}: {}", tr!("형식이 맞지 않는 출력", "malformed output"), one_line(out, 200))));
    };
    let mut delta = tag(out, "delta").filter(|s| !s.is_empty());
    if !n.t("summary") {
        delta = None;
    }
    con.execute(
        "UPDATE nodes SET summary=?, delta=?, summary_version=summary_version+1, summary_at=?, \
         summary_src_size=?, summary_src_at=?, summary_error=NULL, summarizing_at=NULL WHERE session_id=?",
        params![summary, delta, util::now(), end, last_timestamp(path, end), sid],
    )?;
    log(&format!(
        "summarized {} v{} ({} msgs, {}, {})",
        cprefix(sid, 8),
        n.i("summary_version") + 1,
        n_msgs,
        if incremental { "incr" } else { "full" },
        setting(con, "summary_model")?
    ));
    Ok(())
}

pub fn summarize_job(sid: &str) -> Res<()> {
    let con = db::open()?;
    let r = (|| -> Res<()> {
        let t0 = util::now();
        while util::now() - t0 < JOB_MAX_WAIT {
            let Some(n) = node(&con, sid)? else { return Ok(()) };
            let Ok(m) = std::fs::metadata(n.s("transcript_path").unwrap_or_default()) else { break };
            let now = util::now();
            if now - util::mtime(&m) >= QUIET && now - n.f("summary_at").unwrap_or(0.0) >= COOLDOWN {
                break;
            }
            std::thread::sleep(Duration::from_secs(5));
        }
        summarize(&con, sid, false)?;
        Ok(())
    })();
    let _ = con.execute("UPDATE nodes SET job_started_at=NULL WHERE session_id=?", [sid]);
    r
}

/// Stop hook: for a node that sends context and whose transcript grew, start one background summary job
pub fn schedule_summary(con: &Connection, sid: &str) -> Res<()> {
    let Some(n) = node(con, sid)? else { return Ok(()) };
    if targets_of(con, sid)?.is_empty() {
        return Ok(());
    }
    let Ok(m) = std::fs::metadata(n.s("transcript_path").unwrap_or_default()) else { return Ok(()) };
    if (m.len() as i64) <= n.i("summary_src_size") {
        return Ok(());
    }
    let now = util::now();
    let claimed = con.execute(
        "UPDATE nodes SET job_started_at=? WHERE session_id=? AND (job_started_at IS NULL OR job_started_at < ?)",
        params![now, sid, now - JOB_MAX_WAIT - 600.0],
    )?;
    if claimed == 0 {
        return Ok(()); // a scheduled job will summarize up to the newest lines
    }
    spawn_self(&["summarize-job", sid]);
    Ok(())
}

/// When a link is made in the app or CLI: summarize a node without a summary right away, in the background
pub fn spawn_summarize(sid: &str) {
    spawn_self(&["summarize", sid]);
}
