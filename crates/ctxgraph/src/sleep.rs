//! Putting idle conversations to sleep (app setting). Each open Claude uses ~100 MB; a tab that has been
//! idle for long has its Claude ended and resumes with --resume when chosen. This only decides *whether*.

use crate::agents::running_agents;
use crate::procs::{live_sessions, tool_shells};
use crate::transcript::find_transcript;
use crate::util::{self, contains, iso_ts, loads, splitlines, truthy};
use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

const SLEEP_TAIL: u64 = 2 * 1024 * 1024; // the last message is found at the end of the file
const SLEEP_SCHEDULE_TOOLS: [&str; 2] = ["ScheduleWakeup", "CronCreate"];
const SLEEP_SCHEDULE_WINDOW: f64 = 7.0 * 86400.0; // recurring schedules end within 7 days

fn ts_of(o: &Value) -> Option<f64> {
    o.get("timestamp").and_then(Value::as_str).and_then(iso_ts)
}

/// Time of the last user/assistant message. The file's mtime won't do: Claude Code keeps appending
/// untimed metadata lines while a conversation rests.
pub fn last_message_at(path: &Path) -> Option<f64> {
    let size = std::fs::metadata(path).ok()?.len();
    let starts: Vec<u64> = if size > SLEEP_TAIL { vec![size - SLEEP_TAIL, 0] } else { vec![0] };
    for start in starts {
        let buf = util::read_from(path, start).ok()?;
        let mut lines = splitlines(&buf);
        if start > 0 && !lines.is_empty() {
            lines.remove(0); // cut in the middle
        }
        for line in lines.into_iter().rev() {
            if !contains(line, b"\"timestamp\"") {
                continue;
            }
            let Some(o) = loads(line) else { continue };
            if matches!(o.get("type").and_then(Value::as_str), Some("user" | "assistant")) {
                if let Some(ts) = ts_of(&o).filter(|t| *t != 0.0) {
                    return Some(ts);
                }
            }
        }
    }
    None
}

/// Last time a scheduling tool (ScheduleWakeup·CronCreate) was called. Reads the whole file; candidates only.
pub fn last_schedule_at(path: &Path) -> Option<f64> {
    let marks: Vec<Vec<u8>> = SLEEP_SCHEDULE_TOOLS.iter().map(|t| format!("\"name\":\"{t}\"").into_bytes()).collect();
    let f = std::fs::File::open(path).ok()?;
    let mut r = BufReader::new(f);
    let mut last: Option<f64> = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        match r.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return None,
        }
        if !marks.iter().any(|m| contains(&line, m)) {
            continue;
        }
        let Some(o) = loads(&line) else { continue };
        let content = match o.get("message") {
            Some(Value::Object(m)) => m.get("content"),
            _ => None,
        };
        let Some(Value::Array(blocks)) = content else { continue };
        let scheduled = blocks.iter().any(|c| {
            c.get("type").and_then(Value::as_str) == Some("tool_use")
                && c.get("name").and_then(Value::as_str).is_some_and(|n| SLEEP_SCHEDULE_TOOLS.contains(&n))
        });
        if scheduled {
            if let Some(ts) = ts_of(&o).filter(|t| *t != 0.0) {
                if last.is_none_or(|l| ts > l) {
                    last = Some(ts);
                }
            }
        }
    }
    last
}

/// Of `sids` (Claude tabs not visible in the app), those that may sleep: Claude idle, last message (or
/// resume) older than `hours`, no tool command running under it, no running subagent, no schedule in 7 days.
pub fn sleep_candidates(sids: &[String], hours: f64, now: Option<f64>) -> Value {
    let now = now.unwrap_or_else(util::now);
    let limit = hours * 3600.0;
    let live = live_sessions();
    let mut sleep: Vec<Value> = Vec::new();
    let mut skip = Map::new();
    let mut ready: Vec<(String, Value, Option<PathBuf>)> = Vec::new();
    for sid in sids {
        let Some(s) = live.get(sid) else {
            skip.insert(sid.clone(), json!("not-live"));
            continue;
        };
        let status = s.get("status");
        if truthy(status) && status.and_then(Value::as_str) != Some("idle") {
            skip.insert(sid.clone(), status.cloned().unwrap_or(json!("unknown")));
            continue;
        }
        let t = find_transcript(sid);
        let mut last = t.as_deref().and_then(last_message_at);
        if let Some(started) = s.get("startedAt").and_then(Value::as_f64) {
            let started = if started > 1e11 { started / 1000.0 } else { started }; // ms → s
            last = Some(last.unwrap_or(0.0).max(started));
        }
        let Some(last) = last.filter(|l| *l != 0.0) else {
            skip.insert(sid.clone(), json!("no-activity"));
            continue;
        };
        if now - last < limit {
            skip.insert(sid.clone(), json!("recent"));
            continue;
        }
        ready.push((sid.clone(), s.clone(), t));
    }
    let pids: Vec<i64> = ready.iter().filter_map(|(_, s, _)| s.get("pid").and_then(Value::as_i64)).collect();
    let shells = tool_shells(&pids);
    for (sid, s, t) in ready {
        let pid = s.get("pid").and_then(Value::as_i64);
        if pid.is_none_or(|p| shells.get(&p).copied().unwrap_or(1) != 0) {
            skip.insert(sid, json!("tool-running"));
            continue;
        }
        if t.as_deref().is_some_and(|t| running_agents(t, Some(now)) > 0) {
            skip.insert(sid, json!("agent-running")); // background agents run inside this Claude
            continue;
        }
        if let Some(sched) = t.as_deref().and_then(last_schedule_at) {
            if now - sched < SLEEP_SCHEDULE_WINDOW {
                skip.insert(sid, json!("scheduled"));
                continue;
            }
        }
        sleep.push(json!(sid));
    }
    json!({"sleep": sleep, "skip": skip})
}
