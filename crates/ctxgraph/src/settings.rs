//! Settings from an app: plain settings, model profiles, API keys, the folder list and each conversation's
//! work folders. The same writes the Mac app makes in GraphStore.swift, statement for statement, so a value
//! set in one app reads the same in the other.

use crate::error::{Error, Res};
use crate::models::{load_keys, save_keys};
use crate::paths;
use crate::util::{self, now};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

/// Profiles every database has; they can be edited but not deleted
pub const BUILTIN_MODELS: [&str; 4] = ["claude", "claude-opus", "claude-sonnet", "claude-haiku"];

pub fn set_setting(con: &Connection, key: &str, value: &str) -> Res<()> {
    con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES(?1, ?2)", params![key, value])?;
    Ok(())
}

// ── model profiles ──

pub struct Profile<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub provider: &'a str,
    pub model: Option<&'a str>,
    pub small_model: Option<&'a str>,
    pub base_url: Option<&'a str>,
    pub sort: i64,
}

/// Add or replace a profile; empty model fields are stored as NULL
pub fn save_model(con: &Connection, m: &Profile) -> Res<()> {
    let opt = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_string);
    con.execute(
        "INSERT OR REPLACE INTO models(id, name, provider, model, small_model, base_url, sort) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![m.id, m.name, m.provider, opt(m.model), opt(m.small_model), opt(m.base_url), m.sort],
    )?;
    Ok(())
}

/// Delete a profile (never a built-in one): conversations that used it go back to the default, and so do the
/// default and summary model settings that pointed at it
pub fn delete_model(con: &Connection, id: &str) -> Res<()> {
    if BUILTIN_MODELS.contains(&id) {
        return Ok(());
    }
    con.execute("DELETE FROM models WHERE id=?1", [id])?;
    con.execute("UPDATE nodes SET model_id=NULL WHERE model_id=?1", [id])?;
    for (key, fallback) in [("summary_model", "claude-haiku"), ("default_model", "claude")] {
        let cur: Option<String> = con.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).optional()?;
        if cur.as_deref() == Some(id) {
            set_setting(con, key, fallback)?;
        }
    }
    Ok(())
}

// ── API keys (keys.json next to the database, readable by this user only) ──

/// Key names in keys.json: the providers that need one
pub const KEY_NAMES: [&str; 3] = ["openrouter", "anthropic", "custom"];

/// Save a key, or remove it when the value is blank. Ok(true) = saved, Ok(false) = removed.
pub fn set_key(name: &str, value: &str) -> Res<bool> {
    if !KEY_NAMES.contains(&name) {
        return Err(Error::Runtime(format!("unknown key {name}")));
    }
    let mut keys = load_keys();
    let v = value.trim();
    if v.is_empty() {
        keys.remove(name);
    } else {
        keys.insert(name.into(), json!(v));
    }
    save_keys(&keys)?;
    Ok(!v.is_empty())
}

/// Which keys are saved (never the keys themselves)
pub fn key_status() -> Value {
    let keys = load_keys();
    let mut out = serde_json::Map::new();
    for k in KEY_NAMES {
        out.insert(k.into(), json!(keys.get(k).and_then(Value::as_str).is_some_and(|s| !s.is_empty())));
    }
    Value::Object(out)
}

// ── the folder list (places) and each conversation's work folders ──

/// `NSString.standardizingPath`: ~ expanded, `.` and `..` folded, no trailing separator, and on macOS a leading
/// /private dropped when the shorter path also exists (what a folder picker returns for /tmp)
pub fn standard_path(p: &str) -> String {
    let p = util::path_str(&util::expanduser(p));
    let mut out = PathBuf::new();
    for c in Path::new(&p).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    let s = util::path_str(&out);
    #[cfg(target_os = "macos")]
    for pre in ["/private/var/automount", "/var/automount", "/private"] {
        if let Some(rest) = s.strip_prefix(pre)
            && rest.starts_with('/')
            && Path::new(rest).exists()
        {
            return rest.to_string();
        }
    }
    s
}

/// Add a folder (or find the one already there). Returns its id.
pub fn add_place(con: &Connection, path: &str) -> Res<i64> {
    let p = standard_path(path);
    let name = Path::new(&p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.clone());
    let sort: i64 = con.query_row("SELECT COALESCE(MAX(id), 0) FROM places", [], |r| r.get(0))?;
    con.execute(
        "INSERT OR IGNORE INTO places(name, path, sort, created_at) VALUES(?1, ?2, ?3, ?4)",
        params![name, p, sort + 1, now()],
    )?;
    Ok(con.query_row("SELECT id FROM places WHERE path=?1", [&p], |r| r.get(0))?)
}

/// Rename (blank = show the folder's own name)
pub fn rename_place(con: &Connection, id: i64, name: &str) -> Res<()> {
    // Swift trims .whitespaces: spaces and tabs, not line breaks
    let t = name.trim_matches(|c: char| c == '\t' || (c.is_whitespace() && !matches!(c, '\n' | '\r' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}')));
    con.execute("UPDATE places SET name=?1 WHERE id=?2", params![t, id])?;
    Ok(())
}

/// Take a folder off the list, and off every conversation that chose it
pub fn remove_place(con: &Connection, id: i64) -> Res<()> {
    con.execute("DELETE FROM node_places WHERE place_id=?1", [id])?;
    con.execute("DELETE FROM places WHERE id=?1", [id])?;
    Ok(())
}

/// Keep this conversation's new and edited files inside its chosen folders
pub fn set_write_limited(con: &Connection, sid: &str, on: bool) -> Res<()> {
    con.execute("UPDATE nodes SET write_limited=?1 WHERE session_id=?2", params![on as i64, sid])?;
    Ok(())
}

/// Strict mode: shell commands are fenced in too (macOS sandbox, applied when the conversation is reopened)
pub fn set_write_strict(con: &Connection, sid: &str, on: bool) -> Res<()> {
    con.execute("UPDATE nodes SET write_strict=?1 WHERE session_id=?2", params![on as i64, sid])?;
    Ok(())
}

pub fn set_place(con: &Connection, sid: &str, place: i64, on: bool) -> Res<()> {
    if on {
        con.execute("INSERT OR IGNORE INTO node_places(session_id, place_id) VALUES(?1, ?2)", params![sid, place])?;
    } else {
        con.execute("DELETE FROM node_places WHERE session_id=?1 AND place_id=?2", params![sid, place])?;
    }
    Ok(())
}

/// Where keys.json lives, for the settings footnote
pub fn keys_file() -> String {
    util::path_str(&paths::keys_path())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn con() -> Connection {
        db::memory().unwrap()
    }

    #[test]
    fn models() {
        let c = con();
        let p = Profile { id: "my-1", name: "Mine", provider: "openrouter", model: Some("x/y"), small_model: Some(""), base_url: None, sort: 201 };
        save_model(&c, &p).unwrap();
        let (m, s): (Option<String>, Option<String>) =
            c.query_row("SELECT model, small_model FROM models WHERE id='my-1'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((m.as_deref(), s), (Some("x/y"), None));
        set_setting(&c, "default_model", "my-1").unwrap();
        set_setting(&c, "summary_model", "claude-sonnet").unwrap();
        delete_model(&c, "my-1").unwrap();
        delete_model(&c, "claude").unwrap(); // built-in: stays
        let get = |k: &str| -> Option<String> { c.query_row("SELECT value FROM settings WHERE key=?1", [k], |r| r.get(0)).optional().unwrap() };
        assert_eq!(get("default_model").as_deref(), Some("claude"));
        assert_eq!(get("summary_model").as_deref(), Some("claude-sonnet"));
        let n: i64 = c.query_row("SELECT COUNT(*) FROM models WHERE id IN ('my-1', 'claude')", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    #[cfg(unix)]
    fn places() {
        let c = con();
        let a = add_place(&c, "/srv/a/./b/../shop/").unwrap();
        assert_eq!(add_place(&c, "/srv/a/shop").unwrap(), a);
        let (name, path, sort): (String, String, i64) =
            c.query_row("SELECT name, path, sort FROM places WHERE id=?1", [a], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((name.as_str(), path.as_str(), sort), ("shop", "/srv/a/shop", 1));
        let b = add_place(&c, "/srv/b").unwrap();
        let sort: i64 = c.query_row("SELECT sort FROM places WHERE id=?1", [b], |r| r.get(0)).unwrap();
        assert_eq!(sort, a + 1);
        rename_place(&c, a, " \tShop\t ").unwrap();
        let name: String = c.query_row("SELECT name FROM places WHERE id=?1", [a], |r| r.get(0)).unwrap();
        assert_eq!(name, "Shop");
        set_place(&c, "s1", a, true).unwrap();
        set_place(&c, "s1", a, true).unwrap();
        set_place(&c, "s1", b, true).unwrap();
        set_place(&c, "s1", b, false).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM node_places", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        remove_place(&c, a).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM node_places", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    #[cfg(unix)]
    fn paths_fold_like_nsstring() {
        assert_eq!(standard_path("/a/b/../c/."), "/a/c");
        assert_eq!(standard_path("/a//b/"), "/a/b");
        assert_eq!(standard_path("/"), "/");
    }
}
