//! Subagents ("agents" badge under a conversation card). For every agent a conversation starts, Claude Code
//! writes <transcript name>/subagents/agent-<id>.jsonl and .meta.json. `finished` appears in the meta only
//! when the agent ends; a stopped (TaskStop) agent ends with "[Request interrupted…" and no `finished`.

use crate::db::{self, RowExt};
use crate::error::Res;
use crate::util::{self, cprefix, iso_ts, loads, one_line, splitlines, strip, truthy};
use rusqlite::Connection;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const AGENT_TAILS: [u64; 2] = [256 * 1024, 4 * 1024 * 1024]; // report and last time come from the end
const AGENT_PROMPT_MAX: usize = 4000;
const AGENT_REPORT_MAX: usize = 8000;
pub const AGENT_STALE: f64 = 86400.0; // unfinished but silent this long → not running (dead agent)
const INTERRUPT_MARK: &str = "[Request interrupted";

pub fn subagent_dir(transcript: &Path) -> PathBuf {
    transcript.with_extension("").join("subagents")
}

fn block_text(c: Option<&Value>) -> String {
    match c {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .map(|b| b.get("text").and_then(Value::as_str).unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn agent_meta(p: &Path) -> Map<String, Value> {
    match std::fs::read(p).ok().and_then(|b| loads(&b)) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

fn agent_files(transcript: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(subagent_dir(transcript)) else { return vec![] };
    rd.flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.starts_with("agent-") && n.ends_with(".jsonl")
        })
        .map(|e| e.path())
        .collect()
}

fn meta_path(f: &Path) -> PathBuf {
    f.with_extension("meta.json")
}

fn message(o: &Value) -> Map<String, Value> {
    match o.get("message") {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    }
}

/// (instructions received, start time) — the first line is the instruction
fn agent_head(path: &Path) -> (Option<String>, Option<f64>) {
    let Ok(f) = std::fs::File::open(path) else { return (None, None) };
    let mut line = Vec::new();
    use std::io::{BufRead, Read};
    let _ = std::io::BufReader::new(f).take(2 * 1024 * 1024).read_until(b'\n', &mut line);
    let Some(o) = loads(&line) else { return (None, None) };
    if !o.is_object() {
        return (None, None);
    }
    let text = if o.get("type").and_then(Value::as_str) == Some("user") {
        strip(&block_text(message(&o).get("content"))).to_string()
    } else {
        String::new()
    };
    let ts = o.get("timestamp").and_then(Value::as_str).and_then(iso_ts);
    ((!text.is_empty()).then_some(text), ts)
}

pub struct Tail {
    pub last_ts: Option<f64>,
    pub report: Option<String>,
    pub interrupted: bool,
    pub model: Option<String>,
}

/// (time of the last message, the last text it wrote, whether it ended by interruption, model actually used)
fn agent_tail(path: &Path, size: u64) -> Tail {
    let mut last_ts = None;
    let mut report: Option<String> = None;
    let mut model: Option<String> = None;
    let mut interrupted: Option<bool> = None;
    let blank = |m: &Option<String>| m.as_deref().is_none_or(str::is_empty);
    for n in AGENT_TAILS {
        let start = size.saturating_sub(n);
        let Ok(buf) = util::read_range(path, start, size - start) else { break };
        let mut lines = splitlines(&buf);
        if start > 0 && !lines.is_empty() {
            lines.remove(0); // cut in the middle
        }
        for line in lines.into_iter().rev() {
            if !util::contains(line, b"\"type\":\"user\"") && !util::contains(line, b"\"type\":\"assistant\"") {
                continue;
            }
            let Some(o) = loads(line) else { continue };
            let kind = o.get("type").and_then(Value::as_str);
            if !matches!(kind, Some("user" | "assistant")) {
                continue;
            }
            let m = message(&o);
            if last_ts.is_none() {
                last_ts = o.get("timestamp").and_then(Value::as_str).and_then(iso_ts);
            }
            if interrupted.is_none() {
                interrupted = Some(
                    kind == Some("user") && block_text(m.get("content")).trim_start_matches(util::is_space).starts_with(INTERRUPT_MARK),
                );
            }
            if kind == Some("assistant") {
                if let Some(mid) = m.get("model").and_then(Value::as_str) {
                    if blank(&model) && !mid.starts_with('<') {
                        model = Some(mid.to_string());
                    }
                }
                if report.is_none() {
                    let t = strip(&block_text(m.get("content"))).to_string();
                    report = (!t.is_empty()).then_some(t);
                }
            }
            if report.is_some() && !blank(&model) {
                break;
            }
        }
        if report.is_some() || start == 0 {
            break;
        }
    }
    Tail { last_ts, report, interrupted: interrupted.unwrap_or(false), model }
}

/// Agents still running inside this conversation (not finished, not stopped, written within a day)
pub fn running_agents(transcript: &Path, now: Option<f64>) -> i64 {
    let now = now.unwrap_or_else(util::now);
    let mut n = 0;
    for f in agent_files(transcript) {
        if truthy(agent_meta(&meta_path(&f)).get("finished")) {
            continue;
        }
        let Ok(st) = std::fs::metadata(&f) else { continue };
        if now - util::mtime(&st) >= AGENT_STALE {
            continue;
        }
        if !agent_tail(&f, st.len()).interrupted {
            n += 1;
        }
    }
    n
}

/// Agents started by conversations in the graph → agents table (only changed files are read again)
pub fn scan_agents(con: &Connection) -> Res<i64> {
    let cached: HashMap<String, db::Row> = db::query(con, "SELECT agent_id, session_id, mtime, size, meta_mtime FROM agents", [])?
        .into_iter()
        .filter_map(|r| r.s("agent_id").map(|id| (id, r)))
        .collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut changed = 0;
    for n in db::query(con, "SELECT session_id, transcript_path FROM nodes", [])? {
        let Some(tp) = n.s("transcript_path").filter(|s| !s.is_empty()) else { continue };
        let sid = n.s("session_id").unwrap_or_default();
        for f in agent_files(Path::new(&tp)) {
            let stem = f.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            let aid = stem.strip_prefix("agent-").unwrap_or("").to_string();
            let mp = meta_path(&f);
            let Ok(st) = std::fs::metadata(&f) else { continue };
            let mm = std::fs::metadata(&mp).ok().map(|m| util::mtime(&m));
            if aid.is_empty() || seen.contains(&aid) {
                continue;
            }
            seen.insert(aid.clone());
            let (mt, size) = (util::mtime(&st), st.len() as i64);
            if let Some(old) = cached.get(&aid) {
                if old.s("session_id").as_deref() == Some(sid.as_str())
                    && old.f("mtime") == Some(mt)
                    && old.i("size") == size
                    && old.f("meta_mtime") == mm
                {
                    continue;
                }
            }
            let meta = agent_meta(&mp);
            let (prompt, started) = agent_head(&f);
            let tail = agent_tail(&f, st.len());
            let desc = util::nonempty_str(meta.get("description")).map(String::from);
            let label = desc.or_else(|| prompt.clone()).unwrap_or_else(|| aid.clone());
            let finished = truthy(meta.get("finished"));
            let parent = if truthy(meta.get("parentAgentId")) { db::sql(meta.get("parentAgentId")) } else { rusqlite::types::Value::Null };
            let kind = if truthy(meta.get("agentType")) { db::sql(meta.get("agentType")) } else { "agent".to_string().into() };
            let model = match tail.model.filter(|m| !m.is_empty()) {
                Some(m) => rusqlite::types::Value::Text(m),
                None => db::sql(meta.get("model")),
            };
            con.execute(
                "INSERT OR REPLACE INTO agents(agent_id, session_id, parent_agent, kind, description, model, \
                 background, finished, interrupted, started_at, last_at, prompt, report, path, mtime, size, meta_mtime) \
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params![
                    aid,
                    sid,
                    parent,
                    kind,
                    one_line(&label, 120),
                    model,
                    (meta.get("requestShape").and_then(Value::as_str) == Some("background")) as i64,
                    finished as i64,
                    (tail.interrupted && !finished) as i64,
                    started,
                    tail.last_ts,
                    prompt.as_deref().map(|p| cprefix(p, AGENT_PROMPT_MAX).to_string()),
                    tail.report.as_deref().map(|r| cprefix(r, AGENT_REPORT_MAX).to_string()),
                    util::path_str(&f),
                    mt,
                    size,
                    mm,
                ],
            )?;
            changed += 1;
        }
    }
    for aid in cached.keys().filter(|a| !seen.contains(*a)) {
        con.execute("DELETE FROM agents WHERE agent_id=?", [aid])?;
    }
    Ok(changed)
}
