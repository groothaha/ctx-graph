//! Graph edits from an app: workspaces, cards and their places, links, names. These are the database writes
//! the Mac app makes directly in GraphStore.swift, statement for statement, so both apps leave the same rows.
//! Where a card goes (free spots, drop points) is worked out by the app, which knows the layout; this module
//! only writes.

use crate::error::Res;
use crate::util::{self, now};
use rusqlite::{Connection, OptionalExtension, params};

pub const MAIN: &str = "main";

// ── workspaces ──

/// The workspace the app shows (`settings.current_space`)
pub fn set_current_space(con: &Connection, id: &str) -> Res<()> {
    con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('current_space', ?1)", [id])?;
    Ok(())
}

/// New workspace after the others; an empty name becomes `fallback` ("Space n"). Returns its id.
pub fn create_space(con: &Connection, name: &str, fallback: &str) -> Res<String> {
    let id = format!("s-{}", util::random_hex(8));
    let t = name.trim();
    let sort: i64 = con.query_row("SELECT COALESCE(MAX(sort), 0) FROM spaces", [], |r| r.get(0))?;
    con.execute(
        "INSERT INTO spaces(id, name, sort, created_at) VALUES(?1, ?2, ?3, ?4)",
        params![id, if t.is_empty() { fallback } else { t }, sort + 1, now()],
    )?;
    Ok(id)
}

/// Rename (an empty name changes nothing)
pub fn rename_space(con: &Connection, id: &str, name: &str) -> Res<()> {
    let t = name.trim();
    if !t.is_empty() {
        con.execute("UPDATE spaces SET name=?1 WHERE id=?2", params![t, id])?;
    }
    Ok(())
}

/// Swap with the neighbour `d` places away (−1 up, +1 down); the ⌘1…9 numbers follow the order
pub fn move_space(con: &Connection, id: &str, d: i64) -> Res<()> {
    let order: Vec<String> = con
        .prepare("SELECT id FROM spaces ORDER BY sort, created_at")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let Some(i) = order.iter().position(|s| s == id) else { return Ok(()) };
    let j = i as i64 + d;
    if j < 0 || j >= order.len() as i64 {
        return Ok(());
    }
    let mut order = order;
    order.swap(i, j as usize);
    for (k, s) in order.iter().enumerate() {
        con.execute("UPDATE spaces SET sort=?1 WHERE id=?2", params![k as i64, s])?;
    }
    Ok(())
}

/// Delete a workspace (never the main one). Its cards must already be moved out (the app does that first,
/// with `place`, because it decides where they land).
pub fn delete_space(con: &Connection, id: &str) -> Res<()> {
    if id != MAIN {
        con.execute("DELETE FROM spaces WHERE id=?1", [id])?;
    }
    Ok(())
}

// ── cards ──

/// A new card and its place (the place first, so a reader in between never sees it in the wrong workspace)
pub fn insert_node(con: &Connection, id: &str, path: &str, cwd: Option<&str>, space: &str, x: f64, y: f64) -> Res<()> {
    let t = now();
    con.execute(
        "INSERT OR IGNORE INTO placements(session_id, space, x, y, added_at) VALUES(?1, ?2, ?3, ?4, ?5)",
        params![id, space, x, y, t],
    )?;
    con.execute(
        "INSERT OR IGNORE INTO nodes(session_id, transcript_path, cwd, added_at) VALUES(?1, ?2, ?3, ?4)",
        params![id, path, cwd, t],
    )?;
    Ok(())
}

/// Where a card sits in a workspace (after a drag)
pub fn set_position(con: &Connection, id: &str, space: &str, x: f64, y: f64) -> Res<()> {
    con.execute(
        "INSERT INTO placements(session_id, space, x, y, added_at) VALUES(?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(session_id, space) DO UPDATE SET x=excluded.x, y=excluded.y",
        params![id, space, x, y, now()],
    )?;
    Ok(())
}

/// Put a card in `to` at (x, y); when moving (`from` given) it leaves `from`
pub fn place(con: &Connection, id: &str, to: &str, x: f64, y: f64, from: Option<&str>) -> Res<()> {
    con.execute(
        "INSERT OR REPLACE INTO placements(session_id, space, x, y, added_at) VALUES(?1, ?2, ?3, ?4, ?5)",
        params![id, to, x, y, now()],
    )?;
    if let Some(f) = from {
        unplace(con, id, f)?;
    }
    Ok(())
}

/// Take a card out of one workspace only (links and summary stay)
pub fn unplace(con: &Connection, id: &str, space: &str) -> Res<()> {
    con.execute("DELETE FROM placements WHERE session_id=?1 AND space=?2", params![id, space])?;
    Ok(())
}

/// Take a card out of the graph: its places, links, folder scope and what it received or sent
pub fn remove_node(con: &Connection, id: &str) -> Res<()> {
    con.execute("DELETE FROM placements WHERE session_id=?1", [id])?;
    con.execute("DELETE FROM links WHERE src=?1 OR dst=?1", [id])?;
    con.execute("DELETE FROM node_places WHERE session_id=?1", [id])?;
    con.execute("DELETE FROM injections WHERE target=?1 OR source=?1", [id])?;
    con.execute("DELETE FROM nodes WHERE session_id=?1", [id])?;
    Ok(())
}

// ── undo for removals ──

/// What a removal deletes, in the order it comes back (cards before what points at them)
const UNDO_TABLES: [&str; 5] = ["nodes", "placements", "links", "node_places", "injections"];

/// The rows a removal is about to delete, as `{table: [{column: value}]}`, taken in the same transaction as the
/// removal so `restore` can put back exactly those. `what`: `node` (out of the graph: everything `remove_node`
/// deletes), `placement` (out of one workspace), `links` (`pairs`: [[src, dst], …])
pub fn snapshot(con: &Connection, what: &str, id: &str, space: &str, pairs: &[(String, String)]) -> Res<serde_json::Value> {
    let mut out = serde_json::Map::new();
    let mut take = |table: &str, filter: &str, args: Vec<&str>| -> Res<()> {
        let sql = format!("SELECT * FROM {table} WHERE {filter}");
        let rows = out.entry(table).or_insert_with(|| serde_json::Value::Array(Vec::new()));
        if let serde_json::Value::Array(list) = rows {
            list.extend(rows_json(con, &sql, &args)?);
        }
        Ok(())
    };
    match what {
        "node" => {
            take("nodes", "session_id=?1", vec![id])?;
            take("placements", "session_id=?1", vec![id])?;
            take("links", "src=?1 OR dst=?1", vec![id])?;
            take("node_places", "session_id=?1", vec![id])?;
            take("injections", "target=?1 OR source=?1", vec![id])?;
        }
        "placement" => take("placements", "session_id=?1 AND space=?2", vec![id, space])?,
        _ => {
            for (a, b) in pairs {
                take("links", "src=?1 AND dst=?2", vec![a, b])?;
            }
        }
    }
    Ok(serde_json::Value::Object(out))
}

fn rows_json(con: &Connection, sql: &str, args: &[&str]) -> Res<Vec<serde_json::Value>> {
    use rusqlite::types::ValueRef;
    let mut st = con.prepare(sql)?;
    let cols: Vec<String> = st.column_names().map(str::to_string).collect();
    let mut q = st.query(rusqlite::params_from_iter(args))?;
    let mut out = Vec::new();
    while let Some(r) = q.next()? {
        let mut m = serde_json::Map::new();
        for (i, c) in cols.iter().enumerate() {
            let v = r.get_ref(i)?;
            if !matches!(v, ValueRef::Blob(_)) {
                // none of these tables holds blobs. Reals go through JSON text to the page and back: serde_json's
                // float_roundtrip feature makes that exact (timestamps otherwise come back one unit off)
                m.insert(c.clone(), crate::db::vref_json(v));
            }
        }
        out.push(serde_json::Value::Object(m));
    }
    Ok(out)
}

/// Put back what `snapshot` took. Rows that exist again (the card was added back meanwhile) stay as they are now;
/// links, delivery records and placements whose other end is gone by now are left out. Columns are checked against
/// the table, so a snapshot can only name real ones.
pub fn restore(con: &Connection, snap: &serde_json::Value) -> Res<()> {
    let exists = |sql: &str, v: Option<&serde_json::Value>| -> Res<bool> {
        let Some(k) = v.and_then(serde_json::Value::as_str) else { return Ok(false) };
        Ok(con.query_row(sql, [k], |_| Ok(())).optional()?.is_some())
    };
    let node = "SELECT 1 FROM nodes WHERE session_id=?1";
    for table in UNDO_TABLES {
        let Some(rows) = snap.get(table).and_then(serde_json::Value::as_array) else { continue };
        let known: Vec<String> = con
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        for row in rows {
            let Some(m) = row.as_object() else { continue };
            let ok = match table {
                "links" => exists(node, m.get("src"))? && exists(node, m.get("dst"))?,
                "injections" => exists(node, m.get("target"))? && exists(node, m.get("source"))?,
                "placements" => exists(node, m.get("session_id"))? && exists("SELECT 1 FROM spaces WHERE id=?1", m.get("space"))?,
                "node_places" => exists(node, m.get("session_id"))?,
                _ => true,
            };
            let cols: Vec<&String> = m.keys().filter(|k| known.contains(k)).collect();
            if !ok || cols.is_empty() {
                continue;
            }
            let names = cols.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ");
            let marks = (1..=cols.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(", ");
            let vals = cols.iter().map(|c| match &m[c.as_str()] {
                serde_json::Value::Null => rusqlite::types::Value::Null,
                serde_json::Value::Bool(b) => rusqlite::types::Value::Integer(*b as i64),
                serde_json::Value::Number(n) => match n.as_i64() {
                    Some(i) => rusqlite::types::Value::Integer(i),
                    None => rusqlite::types::Value::Real(n.as_f64().unwrap_or(0.0)),
                },
                serde_json::Value::String(s) => rusqlite::types::Value::Text(s.clone()),
                v => rusqlite::types::Value::Text(v.to_string()),
            });
            con.execute(&format!("INSERT OR IGNORE INTO {table}({names}) VALUES({marks})"), rusqlite::params_from_iter(vals))?;
        }
    }
    Ok(())
}

// ── links ──

/// src → dst: src's context goes into dst
pub fn link(con: &Connection, src: &str, dst: &str) -> Res<()> {
    if src != dst {
        con.execute("INSERT OR IGNORE INTO links(src, dst, created_at) VALUES(?1, ?2, ?3)", params![src, dst, now()])?;
    }
    Ok(())
}

pub fn unlink(con: &Connection, src: &str, dst: &str) -> Res<()> {
    con.execute("DELETE FROM links WHERE src=?1 AND dst=?2", params![src, dst])?;
    Ok(())
}

/// Both directions between two cards
pub fn unlink_pair(con: &Connection, a: &str, b: &str) -> Res<()> {
    con.execute("DELETE FROM links WHERE (src=?1 AND dst=?2) OR (src=?2 AND dst=?1)", params![a, b])?;
    Ok(())
}

/// Move an arrow's ends: (src, dst) becomes (new_src, new_dst)
pub fn rewire(con: &Connection, src: &str, dst: &str, new_src: &str, new_dst: &str) -> Res<()> {
    if new_src == new_dst || (new_src == src && new_dst == dst) {
        return Ok(());
    }
    unlink(con, src, dst)?;
    link(con, new_src, new_dst)
}

/// The whole direction between two cards: "forward" (from → to), "backward", or "both"
pub fn set_direction(con: &Connection, from: &str, to: &str, dir: &str) -> Res<()> {
    if from == to {
        return Ok(());
    }
    let t = now();
    con.execute("DELETE FROM links WHERE (src=?1 AND dst=?2) OR (src=?2 AND dst=?1)", params![from, to])?;
    if dir != "backward" {
        con.execute("INSERT INTO links(src, dst, created_at) VALUES(?1, ?2, ?3)", params![from, to, t])?;
    }
    if dir != "forward" {
        con.execute("INSERT INTO links(src, dst, created_at) VALUES(?1, ?2, ?3)", params![to, from, t])?;
    }
    Ok(())
}

// ── names ──

/// Name a conversation (in the graph or not). Empty, or the same as Claude Code's title, removes the name so
/// the card follows Claude Code's title again.
pub fn set_label(con: &Connection, id: &str, label: &str, claude_title: Option<&str>) -> Res<()> {
    let t = label.trim();
    if t.is_empty() || Some(t) == claude_title {
        con.execute("DELETE FROM labels WHERE session_id=?1", [id])?;
    } else {
        con.execute(
            "INSERT OR REPLACE INTO labels(session_id, label, set_at) VALUES(?1, ?2, ?3)",
            params![id, t, now()],
        )?;
    }
    Ok(())
}

/// The model profile a conversation opens with (None = the default Claude login)
pub fn set_node_model(con: &Connection, id: &str, model: Option<&str>) -> Res<()> {
    con.execute("UPDATE nodes SET model_id=?1 WHERE session_id=?2", params![model, id])?;
    Ok(())
}

/// Does the card still need a first summary before it can send context? (version 0 → summarize after linking)
pub fn needs_summary(con: &Connection, id: &str) -> Res<bool> {
    let v: Option<i64> = con
        .query_row("SELECT summary_version FROM nodes WHERE session_id=?1", [id], |r| r.get(0))
        .optional()?;
    Ok(v == Some(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn rows(con: &Connection, sql: &str) -> Vec<String> {
        con.prepare(sql)
            .unwrap()
            .query_map([], |r| {
                let n = r.as_ref().column_count();
                Ok((0..n)
                    .map(|i| match db::vref_json(r.get_ref(i).unwrap()) {
                        serde_json::Value::String(s) => s,
                        v => v.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join("|"))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn undo_puts_back_exactly_what_a_removal_took() {
        let con = db::memory().unwrap();
        let s2 = create_space(&con, "Docs", "Space 2").unwrap();
        for (id, at) in [("a", 1798805134.0015597), ("b", 1798805135.25), ("c", 1798805136.5)] {
            insert_node(&con, id, &format!("/t/{id}.jsonl"), Some("/w"), MAIN, 10.0, 20.0).unwrap();
            con.execute("UPDATE nodes SET summary='s', summary_version=3, summary_at=?2, summary_src_at=?2, added_at=?2 WHERE session_id=?1",
                        params![id, at]).unwrap();
        }
        place(&con, "a", &s2, 300.0, 40.0, None).unwrap();
        link(&con, "a", "b").unwrap();
        link(&con, "c", "a").unwrap();
        con.execute("INSERT INTO injections(target, source, version, at, src_at) VALUES('b', 'a', 3, 1798805199.0015597, 1798805134.0015597)", []).unwrap();
        con.execute("INSERT INTO node_places(session_id, place_id) VALUES('a', 7)", []).unwrap();
        let all = |con: &Connection| -> Vec<Vec<String>> {
            UNDO_TABLES.iter().map(|t| { let mut r = rows(con, &format!("SELECT * FROM {t}")); r.sort(); r }).collect()
        };
        let before = all(&con);
        // the whole card: the snapshot travels to the page as JSON text and back, like the app's
        let snap = snapshot(&con, "node", "a", "", &[]).unwrap();
        let back: serde_json::Value = serde_json::from_str(&snap.to_string()).unwrap();
        remove_node(&con, "a").unwrap();
        assert_ne!(all(&con), before);
        restore(&con, &back).unwrap();
        assert_eq!(all(&con), before, "every row as it was, to the last digit");
        // one arrow; and a link whose other card is gone by then stays out
        let snap = snapshot(&con, "links", "", "", &[("c".into(), "a".into())]).unwrap();
        unlink(&con, "c", "a").unwrap();
        remove_node(&con, "c").unwrap();
        restore(&con, &snap).unwrap();
        assert!(rows(&con, "SELECT src FROM links WHERE dst='a'").is_empty());
        // a snapshot can only name real columns
        let bad = serde_json::json!({"links": [{"src": "a", "dst": "b", "created_at": 1, "x; DROP TABLE nodes": 1}]});
        unlink(&con, "a", "b").unwrap();
        restore(&con, &bad).unwrap();
        assert_eq!(rows(&con, "SELECT src, dst FROM links"), ["a|b"]);
    }

    #[test]
    fn workspaces() {
        let con = db::memory().unwrap();
        let a = create_space(&con, "  Docs ", "Space 2").unwrap();
        let b = create_space(&con, "", "Space 3").unwrap();
        assert!(a.starts_with("s-") && a.len() == 10 && a != b);
        assert_eq!(rows(&con, "SELECT name, sort FROM spaces ORDER BY sort"), [format!("{}|0", main_name(&con)), "Docs|1".into(), "Space 3|2".into()]);
        rename_space(&con, &a, "   ").unwrap();
        rename_space(&con, &a, "Notes").unwrap();
        move_space(&con, &b, -1).unwrap();
        move_space(&con, &b, -5).unwrap(); // out of range: nothing
        let order = rows(&con, "SELECT name FROM spaces ORDER BY sort");
        assert_eq!(order[1..], ["Space 3".to_string(), "Notes".to_string()]);
        delete_space(&con, MAIN).unwrap();
        delete_space(&con, &a).unwrap();
        assert_eq!(rows(&con, "SELECT id FROM spaces").len(), 2, "main stays, Notes goes");
        set_current_space(&con, &b).unwrap();
        assert_eq!(db::setting(&con, "current_space").unwrap(), b);
    }

    fn main_name(con: &Connection) -> String {
        con.query_row("SELECT name FROM spaces WHERE id='main'", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn cards_and_links() {
        let con = db::memory().unwrap();
        insert_node(&con, "a", "/t/a.jsonl", Some("/w"), MAIN, 200.0, 130.0).unwrap();
        insert_node(&con, "b", "/t/b.jsonl", None, MAIN, 500.0, 130.0).unwrap();
        insert_node(&con, "c", "/t/c.jsonl", None, MAIN, 800.0, 130.0).unwrap();
        set_position(&con, "a", MAIN, 210.0, 140.0).unwrap();
        place(&con, "b", "docs", 10.0, 20.0, None).unwrap(); // also show
        place(&con, "c", "docs", 30.0, 40.0, Some(MAIN)).unwrap(); // move
        assert_eq!(rows(&con, "SELECT session_id, space, x, y FROM placements ORDER BY session_id, space"), [
            "a|main|210.0|140.0",
            "b|docs|10.0|20.0",
            "b|main|500.0|130.0",
            "c|docs|30.0|40.0",
        ]);
        link(&con, "a", "a").unwrap(); // never to itself
        link(&con, "a", "b").unwrap();
        link(&con, "a", "b").unwrap();
        set_direction(&con, "b", "c", "both").unwrap();
        rewire(&con, "a", "b", "b", "a").unwrap(); // flip
        let links = || rows(&con, "SELECT src, dst FROM links ORDER BY src, dst");
        assert_eq!(links(), ["b|a", "b|c", "c|b"]);
        set_direction(&con, "b", "c", "backward").unwrap();
        unlink(&con, "b", "a").unwrap();
        assert_eq!(links(), ["c|b"]);
        unlink_pair(&con, "b", "c").unwrap();
        assert!(links().is_empty());
        assert!(needs_summary(&con, "a").unwrap());
        link(&con, "a", "c").unwrap();
        unplace(&con, "b", "docs").unwrap();
        remove_node(&con, "c").unwrap();
        assert_eq!(rows(&con, "SELECT session_id FROM nodes ORDER BY 1"), ["a", "b"]);
        assert!(links().is_empty(), "links of a removed card go with it");
        set_label(&con, "a", " Backend ", Some("Claude title")).unwrap();
        assert_eq!(rows(&con, "SELECT label FROM labels"), ["Backend"]);
        set_label(&con, "a", "Claude title", Some("Claude title")).unwrap();
        assert!(rows(&con, "SELECT label FROM labels").is_empty(), "same as Claude Code's title = no name");
    }

    #[test]
    fn ids() {
        let u = util::uuid4();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert!("89ab".contains(&u[19..20]), "{u}");
        assert_ne!(util::uuid4(), u);
    }
}
