//! Graph edits (step 4b): the page sends a list of operations, run here in one transaction with the core's
//! `edit` module (the same statements the Mac app runs). Where a card lands is decided by the page.

use crate::{App, Out};
use ctxgraph::edit;
use serde_json::{Value, json};

fn s<'a>(op: &'a Value, k: &str) -> Result<&'a str, String> {
    op.get(k).and_then(Value::as_str).ok_or_else(|| format!("edit: missing {k} in {op}"))
}

fn f(op: &Value, k: &str) -> Result<f64, String> {
    op.get(k).and_then(Value::as_f64).ok_or_else(|| format!("edit: missing {k} in {op}"))
}

fn opt<'a>(op: &'a Value, k: &str) -> Option<&'a str> {
    op.get(k).and_then(Value::as_str).filter(|v| !v.is_empty())
}

/// Where Claude Code will write a new conversation's transcript: ~/.claude/projects/<cwd, every character but
/// ASCII letters and digits as "-">/<id>.jsonl
fn transcript_path(id: &str, cwd: &str) -> String {
    let enc: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    ctxgraph::paths::projects().join(enc).join(format!("{id}.jsonl")).to_string_lossy().into_owned()
}

/// One operation; returns what the page needs back (a new workspace's id), else null
fn apply(con: &rusqlite::Connection, op: &Value) -> Result<Value, String> {
    let e = |r: ctxgraph::error::Res<()>| r.map(|_| Value::Null).map_err(|e| e.to_string());
    match s(op, "op")? {
        "space.current" => e(edit::set_current_space(con, s(op, "id")?)),
        "space.create" => edit::create_space(con, opt(op, "name").unwrap_or(""), s(op, "fallback")?)
            .map(|id| json!(id))
            .map_err(|e| e.to_string()),
        "space.rename" => e(edit::rename_space(con, s(op, "id")?, s(op, "name")?)),
        "space.move" => e(edit::move_space(con, s(op, "id")?, op.get("d").and_then(Value::as_i64).unwrap_or(0))),
        "space.delete" => e(edit::delete_space(con, s(op, "id")?)),
        "node.insert" => e(edit::insert_node(con, s(op, "id")?, s(op, "path")?, opt(op, "cwd"), s(op, "space")?, f(op, "x")?, f(op, "y")?)),
        // a conversation started here: its transcript doesn't exist yet (Paths.transcript)
        "node.pending" => {
            let (id, cwd) = (s(op, "id")?, s(op, "cwd")?);
            let path = transcript_path(id, cwd);
            e(edit::insert_node(con, id, &path, Some(cwd), s(op, "space")?, f(op, "x")?, f(op, "y")?))
        }
        "node.position" => e(edit::set_position(con, s(op, "id")?, s(op, "space")?, f(op, "x")?, f(op, "y")?)),
        "node.place" => e(edit::place(con, s(op, "id")?, s(op, "to")?, f(op, "x")?, f(op, "y")?, opt(op, "from"))),
        "node.unplace" => e(edit::unplace(con, s(op, "id")?, s(op, "space")?)),
        "node.remove" => e(edit::remove_node(con, s(op, "id")?)),
        "link" => e(edit::link(con, s(op, "src")?, s(op, "dst")?)),
        "unlink" => e(edit::unlink(con, s(op, "src")?, s(op, "dst")?)),
        "unlink.pair" => e(edit::unlink_pair(con, s(op, "a")?, s(op, "b")?)),
        "rewire" => e(edit::rewire(con, s(op, "src")?, s(op, "dst")?, s(op, "newSrc")?, s(op, "newDst")?)),
        "direction" => e(edit::set_direction(con, s(op, "from")?, s(op, "to")?, s(op, "dir")?)),
        "node.model" => e(edit::set_node_model(con, s(op, "id")?, opt(op, "model").filter(|m| *m != "claude"))),
        "label" => e(edit::set_label(con, s(op, "id")?, op.get("label").and_then(Value::as_str).unwrap_or(""), opt(op, "claudeTitle"))),
        other => Err(format!("edit: unknown op {other}")),
    }
}

/// Run `ops` in order, all or nothing. Returns each operation's result.
#[tauri::command]
pub async fn edit(app: tauri::State<'_, App>, ops: Vec<Value>) -> Out<Vec<Value>> {
    if app.newer.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Err(ctxgraph::tr!(
            "이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요",
            "This data comes from a newer CtxGraph, so it isn't changed"
        ));
    }
    let mut out = Ok(Vec::new());
    app.with(|con| {
        let tx = con.unchecked_transaction()?;
        out = ops.iter().map(|op| apply(&tx, op)).collect();
        if out.is_ok() {
            tx.commit()?;
        }
        Ok(())
    })?;
    out
}

/// Cards that send context need a summary: after linking, the page asks for one when the card has none yet
#[tauri::command]
pub async fn needs_summary(app: tauri::State<'_, App>, id: String) -> Out<bool> {
    app.with(|con| edit::needs_summary(con, &id))
}

/// Summarize now (the Mac app's "Summarize Now", and a first summary after linking). Runs on its own
/// connection, since a summary can take a minute. Returns the node's summary version and error.
#[tauri::command]
pub async fn summarize(id: String, force: bool) -> Out<Value> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let con = ctxgraph::db::open().map_err(|e| e.to_string())?;
        let ok = ctxgraph::summary::summarize(&con, &id, force).map_err(|e| e.to_string())?;
        let n: (i64, Option<String>) = con
            .query_row("SELECT summary_version, summary_error FROM nodes WHERE session_id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?;
        Ok(json!({"ok": ok, "version": n.0, "error": n.1}))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// An id for a conversation started from the app (claude --session-id)
#[tauri::command]
pub fn new_session_id() -> String {
    ctxgraph::util::uuid4()
}

#[cfg(test)]
mod tests {
    #[test]
    fn transcript_path_matches_claude_code() {
        let p = super::transcript_path("abc", "/Users/me/my app.v2");
        assert!(p.ends_with(&format!("projects{}-Users-me-my-app-v2{}abc.jsonl", std::path::MAIN_SEPARATOR, std::path::MAIN_SEPARATOR)), "{p}");
        let w = super::transcript_path("abc", "C:\\Users\\me\\프로젝트");
        assert!(w.contains("C--Users-me----"), "{w}");
    }
}
