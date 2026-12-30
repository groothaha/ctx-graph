//! Work folders: a conversation can be limited to "create and edit files only inside the chosen places"
//! (nodes.write_limited + node_places). UserPromptSubmit tells Claude once when it changes; PreToolUse blocks
//! file tools outside. Strict mode (nodes.write_strict) also wraps shell commands with sandbox-exec (macOS).

use crate::db::{self, RowExt};
use crate::error::Res;
use crate::paths;
use crate::pyjson;
use crate::util::{self, cprefix, log, realpath};
use crate::SCHEMA_VERSION;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::time::Duration;

const SCOPE_TOOLS: [&str; 4] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
pub const SCOPE_SOURCE: &str = "__scope__"; // injections row that records the last scope notice
/// Always writable inside the sandbox so Claude Code and hooks keep working (settings, caches, temp)
const SANDBOX_SYSTEM_DIRS: [&str; 7] =
    [".claude", ".local/share/claude", ".local/state/claude", ".cache", ".npm", "Library/Caches", "Library/Keychains"];

/// (place id, name, real path)
pub type Place = (i64, String, String);

fn basename(p: &str) -> &str {
    let t = p.trim_end_matches(['/', '\\']);
    t.rsplit(['/', '\\']).next().unwrap_or("")
}

/// None = no limit. Otherwise the places — empty means no file may be edited.
pub fn write_scope(con: &Connection, sid: &str) -> Res<Option<Vec<Place>>> {
    let Some(r) = db::query_one(con, "SELECT write_limited FROM nodes WHERE session_id=?", [sid])? else { return Ok(None) };
    if !r.t("write_limited") {
        return Ok(None);
    }
    let rows = db::query(
        con,
        "SELECT p.id, p.name, p.path FROM node_places np JOIN places p ON p.id = np.place_id \
         WHERE np.session_id=? ORDER BY p.sort, p.id",
        [sid],
    )?;
    Ok(Some(
        rows.into_iter()
            .map(|row| {
                let path = row.s("path").unwrap_or_default();
                let name = row
                    .s("name")
                    .filter(|n| !n.is_empty())
                    .or_else(|| Some(basename(&path).to_string()).filter(|b| !b.is_empty()))
                    .unwrap_or_else(|| path.clone());
                (row.i("id"), name, realpath(&path))
            })
            .collect(),
    ))
}

/// all | p:sorted ids — decides whether to tell Claude again
pub fn scope_key(scope: &Option<Vec<Place>>) -> String {
    match scope {
        None => "all".into(),
        Some(s) => {
            let mut ids: Vec<i64> = s.iter().map(|x| x.0).collect();
            ids.sort();
            format!("p:{}", ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(","))
        }
    }
}

/// The scope only in strict mode (shell commands blocked too), else None
pub fn sandbox_scope(con: &Connection, sid: &str) -> Res<Option<Vec<Place>>> {
    let scope = write_scope(con, sid)?;
    if scope.is_none() {
        return Ok(None);
    }
    let strict = db::query_one(con, "SELECT write_strict FROM nodes WHERE session_id=?", [sid])?.is_some_and(|r| r.t("write_strict"));
    Ok(if strict { scope } else { None })
}

/// The sandbox applied to a running Claude (none | p:id…); the app compares it to decide "reopen to apply"
pub fn sandbox_key(scope: &Option<Vec<Place>>) -> String {
    if scope.is_none() { "none".into() } else { scope_key(scope) }
}

/// Never organized, always allowed: Claude's own memory and plans (~/.claude), temp folders
fn always_writable() -> Vec<String> {
    let mut dirs = vec![util::path_str(&paths::home().join(".claude"))];
    if cfg!(unix) {
        dirs.push("/private/tmp".into());
        dirs.push("/private/var/folders".into());
    }
    dirs.push(util::path_str(&std::env::temp_dir()));
    dirs.iter().map(|d| realpath(d)).collect()
}

fn fold(s: &str) -> String {
    if cfg!(any(target_os = "macos", windows)) { s.to_lowercase() } else { s.to_string() } // case-insensitive volumes
}

fn path_inside(path: &str, roots: &[String]) -> bool {
    let sep = std::path::MAIN_SEPARATOR;
    let rp = fold(&realpath(path));
    roots.iter().any(|r| {
        let r = fold(r.trim_end_matches(['/', sep]));
        rp == r || rp.starts_with(&format!("{r}{sep}"))
    })
}

fn sb_str(p: &str) -> String {
    format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\""))
}

fn sb_rx(p: &str) -> String {
    p.chars().map(|c| if ".^$|()[]{}*+?\\".contains(c) { format!("\\{c}") } else { c.to_string() }).collect()
}

/// sandbox-exec profile: writes only inside the chosen places and where Claude Code must write
pub fn sandbox_profile(scope: &[Place]) -> String {
    let home = realpath(&util::path_str(&paths::home()));
    let mut allow: Vec<String> = scope.iter().map(|(_, name, p)| format!("  (subpath {})  ; {name}", sb_str(p))).collect();
    let mut sysdirs: Vec<String> = SANDBOX_SYSTEM_DIRS.iter().map(|d| format!("{home}/{d}")).collect();
    sysdirs.extend([realpath(&util::path_str(&paths::app_dir())), "/private/tmp".into(), "/private/var/folders".into(), "/dev".into()]);
    allow.extend(sysdirs.iter().map(|p| format!("  (subpath {})", sb_str(p))));
    allow.push(format!("  (regex #\"^{}/\\.claude\\.json\")", sb_rx(&home)));
    let mut lines = vec![
        ";; CtxGraph 가 만든 수정 범위 (앱 터미널에서 대화를 열 때마다 다시 만듦)".to_string(),
        "(version 1)".into(),
        "(allow default)".into(),
        "(deny file-write*)".into(),
        "(allow file-write*".into(),
    ];
    lines.extend(allow);
    lines.push(")".into());
    lines.push(";; ps·top 은 setuid 라 샌드박스 안에서 실행이 막히므로 샌드박스 밖에서 (읽기만 하는 도구)".into());
    lines.push("(allow process-exec (literal \"/bin/ps\") (literal \"/usr/bin/top\") (with no-sandbox))".into());
    lines.push(String::new());
    lines.join("\n")
}

fn place_lines(scope: &[Place]) -> String {
    scope.iter().map(|(_, name, p)| format!("- {name}: {p}")).collect::<Vec<_>>().join("\n")
}

/// Tell Claude once when the scope changed (again after resume·compact). record=false is the preview.
pub fn scope_notice(con: &Connection, sid: &str, record: bool) -> Res<Option<String>> {
    let scope = write_scope(con, sid)?;
    let key = scope_key(&scope);
    let ver = crc32fast::hash(key.as_bytes()) as i64;
    let row = db::query_one(con, "SELECT version FROM injections WHERE target=? AND source=?", params![sid, SCOPE_SOURCE])?;
    let Some(scope) = scope else {
        if row.is_none() {
            return Ok(None);
        }
        if record {
            con.execute("DELETE FROM injections WHERE target=? AND source=?", params![sid, SCOPE_SOURCE])?;
        }
        return Ok(Some(tr!(
            "[CtxGraph 작업 폴더] 사용자가 이 대화의 작업 폴더 지정을 풀었습니다. 이제 파일 위치 제한이 없습니다.",
            "[CtxGraph work folder] The user removed this conversation's work folder. There is no file location restriction anymore."
        )));
    };
    if row.as_ref().is_some_and(|r| r.i("version") == ver) {
        return Ok(None);
    }
    if record {
        con.execute(
            "INSERT OR REPLACE INTO injections(target, source, version, at) VALUES(?,?,?,?)",
            params![sid, SCOPE_SOURCE, ver, util::now()],
        )?;
    }
    let mut places = place_lines(&scope);
    if places.is_empty() {
        places = tr!("- (없음 — 파일을 만들거나 고치지 말 것)", "- (none — do not create or edit files)");
    }
    Ok(Some(
        tr!(
            "[CtxGraph 작업 폴더] 사용자가 파일 정리를 위해 이 대화의 작업 폴더를 정했습니다. \
             이 대화에서 만들거나 고치는 파일(코드·스크립트·데이터·결과물·메모)은 아래 폴더 안에 두세요. \
             셸 명령으로 파일을 만들 때도 마찬가지이고, 필요하면 그 안에 하위 폴더를 만들어 정리하세요. \
             다른 곳의 파일은 읽기만 하세요. 잠깐 쓰고 버릴 파일은 /tmp 를 써도 됩니다. \
             폴더 밖의 기존 파일을 꼭 고쳐야 하면 먼저 사용자에게 물어보세요.\n",
            "[CtxGraph work folder] To keep files organized, the user set work folders for this conversation. \
             Put the files this conversation creates or edits (code, scripts, data, outputs, notes) inside the folders below. \
             The same goes for files created with shell commands; make subfolders inside them if useful. \
             Only read files elsewhere. Throwaway files may go in /tmp. \
             If you really must edit an existing file outside these folders, ask the user first.\n"
        ) + &places,
    ))
}

/// PreToolUse: block file tools outside the scope. Runs on every file edit of every conversation, so it stays
/// light (no schema setup or migration).
pub fn pretool_check(data: &Value) -> Res<()> {
    let tool = data.get("tool_name").and_then(Value::as_str).unwrap_or("");
    if !SCOPE_TOOLS.contains(&tool) || !paths::db_path().exists() {
        return Ok(());
    }
    let sid = match data.get("session_id") {
        Some(v) if util::truthy(Some(v)) => util::py_str(Some(v)),
        _ => return Ok(()),
    };
    let ti = data.get("tool_input").cloned().unwrap_or(json!({}));
    let path = ["file_path", "notebook_path", "path"].iter().map(|k| ti.get(*k)).find(|v| util::truthy(*v)).flatten();
    let Some(mut path) = path.and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from) else { return Ok(()) };
    let Ok(con) = Connection::open(paths::db_path()) else { return Ok(()) };
    let _ = con.busy_timeout(Duration::from_secs(3));
    let scope = match db::schema_version(&con) {
        Ok(v) if v > SCHEMA_VERSION => return Ok(()),
        Ok(_) => match write_scope(&con, &sid) {
            Ok(s) => s,
            Err(_) => return Ok(()), // database before migration etc. → don't block
        },
        Err(_) => return Ok(()),
    };
    drop(con);
    let Some(scope) = scope else { return Ok(()) };
    if !std::path::Path::new(&path).is_absolute() {
        let cwd = data
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| util::path_str(&std::env::current_dir().unwrap_or_default()));
        path = util::path_str(&std::path::Path::new(&cwd).join(&path));
    }
    let mut roots: Vec<String> = scope.iter().map(|x| x.2.clone()).collect();
    roots.extend(always_writable());
    if path_inside(&path, &roots) {
        return Ok(());
    }
    let mut places = place_lines(&scope);
    if places.is_empty() {
        places = tr!("- (없음)", "- (none)");
    }
    let reason = tr!(
        format!(
            "정리 규칙: 이 대화의 파일은 작업 폴더 안에만 둡니다. 그래서 이 위치는 쓰지 않았습니다: {path}\n\
             작업 폴더:\n{places}\n\
             새 파일이면 작업 폴더 안의 알맞은 곳에 다시 만드세요. 폴더 밖의 기존 파일을 꼭 고쳐야 하면 \
             사용자에게 물어보세요 (CtxGraph 앱에서 작업 폴더를 추가할 수 있음)."
        ),
        format!(
            "Organizing rule: this conversation keeps its files inside its work folders, so this location was not written: {path}\n\
             Work folders:\n{places}\n\
             If it's a new file, create it again in a suitable place inside a work folder. If you really must edit an \
             existing file outside them, ask the user (work folders can be added in the CtxGraph app)."
        )
    );
    println!(
        "{}",
        pyjson::dumps(&json!({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                                    "permissionDecisionReason": reason}}))
    );
    log(&format!("scope: 막음 {} {tool} {path}", cprefix(&sid, 8)));
    Ok(())
}
