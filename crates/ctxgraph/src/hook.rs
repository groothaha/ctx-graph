//! The hook entry point (stdin JSON). It never blocks a conversation: errors are logged, exit is always 0.

use crate::db::{self, node};
use crate::error::{Error, Res};
use crate::inject::build_injection;
use crate::pyjson;
use crate::scan::set_health;
use crate::scope::{pretool_check, scope_notice};
use crate::summary::schedule_summary;
use crate::transcript::last_assistant_line;
use crate::util::{self, log, one_line, truthy};
use crate::SCHEMA_VERSION;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::io::Read;

pub fn add_term_event(con: &Connection, tab: &str, kind: &str, message: Option<&str>) -> Res<()> {
    con.execute("INSERT INTO term_events(tab, kind, message, at) VALUES(?,?,?,?)", params![tab, kind, message, util::now()])?;
    con.execute("DELETE FROM term_events WHERE id < (SELECT MAX(id) - 500 FROM term_events)", [])?;
    Ok(())
}

/// A Claude in an app terminal tab finished a turn (Stop) or waits for input (Notification): tell the app
fn record_term_event(con: &Connection, data: &Value) -> Res<()> {
    let tab = match crate::paths::env_nonempty("CTXGRAPH_TAB") {
        Some(t) => Some(t),
        None if std::env::var("TERM_PROGRAM").as_deref() == Ok("CtxGraph") && truthy(data.get("session_id")) => {
            Some(util::py_str(data.get("session_id"))) // tabs opened before this feature (tab id = session id)
        }
        None => None,
    };
    let Some(tab) = tab else { return Ok(()) };
    if data.get("hook_event_name").and_then(Value::as_str) == Some("Notification") {
        let msg = util::nonempty_str(data.get("message")).map(String::from).unwrap_or_else(|| tr!("입력을 기다려요", "Waiting for your input"));
        return add_term_event(con, &tab, "input", Some(&one_line(&msg, 160)));
    }
    let msg = match data.get("last_assistant_message").and_then(Value::as_str) {
        Some(m) if !util::strip(m).is_empty() => Some(one_line(m, 160)),
        _ => last_assistant_line(data.get("transcript_path").and_then(Value::as_str)),
    };
    let msg = msg.filter(|m| !m.is_empty()).unwrap_or_else(|| tr!("응답을 마쳤어요", "Finished responding"));
    add_term_event(con, &tab, "done", Some(&msg))
}

/// If Claude Code changes what it passes to hooks, tell the app instead of silently not working
fn check_hook_payload(con: &Connection, data: &Value) {
    let ev = data.get("hook_event_name").filter(|v| truthy(Some(v))).map(|v| util::py_str(Some(v)));
    match ev.as_deref() {
        None => set_health(
            con,
            "health_hook",
            Some(&tr!(
                "훅 입력에 hook_event_name 이 없어요 — Claude Code 훅 형식이 바뀐 것 같아요",
                "Hook input has no hook_event_name — the Claude Code hook format may have changed"
            )),
        ),
        Some(ev @ ("UserPromptSubmit" | "Stop" | "SessionStart")) if !truthy(data.get("session_id")) => set_health(
            con,
            "health_hook",
            Some(&tr!(
                format!("{ev} 훅 입력에 session_id 가 없어요 — Claude Code 훅 형식이 바뀐 것 같아요"),
                format!("{ev} hook input has no session_id — the Claude Code hook format may have changed")
            )),
        ),
        Some("UserPromptSubmit") => set_health(con, "health_hook", None),
        _ => {}
    }
}

pub fn handle_hook() -> Res<()> {
    if crate::paths::env_nonempty("CTXGRAPH_INTERNAL").is_some() {
        return Ok(());
    }
    let mut raw = Vec::new();
    if std::io::stdin().read_to_end(&mut raw).is_err() {
        return Ok(());
    }
    let Some(data) = util::loads(&raw) else { return Ok(()) };
    if !data.is_object() {
        return Ok(());
    }
    let event = data.get("hook_event_name").and_then(Value::as_str).unwrap_or("").to_string();
    if event == "PreToolUse" {
        return pretool_check(&data);
    }
    let con = match db::connect(false) {
        Err(Error::NewerSchema(v)) => {
            log(&format!("hook: DB v{v} > v{SCHEMA_VERSION} — 건너뜀"));
            return Ok(());
        }
        Err(e) => return Err(e),
        Ok(None) => return Ok(()),
        Ok(Some(c)) => c,
    };
    check_hook_payload(&con, &data);
    if event == "Stop" || event == "Notification" {
        if let Err(e) = record_term_event(&con, &data) {
            match e {
                Error::Sql(e) => log(&format!("term event error: {e:?}")),
                other => return Err(other),
            }
        }
        if event == "Notification" {
            return Ok(());
        }
    }
    if !truthy(data.get("session_id")) {
        return Ok(());
    }
    let sid = util::py_str(data.get("session_id"));
    if node(&con, &sid)?.is_none() {
        return Ok(());
    }
    if let Some(tp) = util::nonempty_str(data.get("transcript_path")) {
        if std::path::Path::new(tp).exists() {
            con.execute("UPDATE nodes SET transcript_path=? WHERE session_id=? AND transcript_path<>?", params![tp, sid, tp])?;
        }
    }
    match event.as_str() {
        "UserPromptSubmit" => {
            let parts: Vec<String> = [scope_notice(&con, &sid, true)?, build_injection(&con, &sid)?].into_iter().flatten().collect();
            let ctx = parts.join("\n\n");
            if !ctx.is_empty() {
                println!(
                    "{}",
                    pyjson::dumps(&json!({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": ctx}}))
                );
            }
        }
        "SessionStart" => {
            if matches!(data.get("source").and_then(Value::as_str), Some("resume" | "compact")) {
                con.execute("DELETE FROM injections WHERE target=?", [&sid])?;
            }
        }
        "Stop" => schedule_summary(&con, &sid)?,
        _ => {}
    }
    Ok(())
}
