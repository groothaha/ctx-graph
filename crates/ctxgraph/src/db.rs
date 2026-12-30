//! graph.sqlite: schema, migrations, defaults and row helpers.

use crate::error::{Error, Res};
use crate::paths;
use crate::transcript::last_timestamp;
use crate::util::{self, log, one_line, truthy};
use crate::SCHEMA_VERSION;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, ErrorCode, OptionalExtension, Params};
use serde_json::{Map, Value};
use std::path::Path;
use std::time::{Duration, Instant};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS nodes(
  session_id       TEXT PRIMARY KEY,
  transcript_path  TEXT NOT NULL,
  cwd              TEXT,
  label            TEXT,
  x                REAL,
  y                REAL,
  added_at         REAL NOT NULL,
  summary          TEXT,
  delta            TEXT,
  summary_version  INTEGER NOT NULL DEFAULT 0,
  summary_at       REAL,
  summary_src_size INTEGER NOT NULL DEFAULT 0,
  summary_error    TEXT,
  job_started_at   REAL,
  summarizing_at   REAL,
  summary_src_at   REAL
);
CREATE TABLE IF NOT EXISTS links(
  src        TEXT NOT NULL,
  dst        TEXT NOT NULL,
  created_at REAL NOT NULL,
  PRIMARY KEY(src, dst),
  CHECK(src <> dst)
);
CREATE INDEX IF NOT EXISTS links_dst ON links(dst);
CREATE TABLE IF NOT EXISTS injections(
  target  TEXT NOT NULL,
  source  TEXT NOT NULL,
  version INTEGER NOT NULL,
  at      REAL NOT NULL,
  src_at  REAL,
  PRIMARY KEY(target, source)
);
CREATE TABLE IF NOT EXISTS sessions(
  path          TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  cwd           TEXT,
  agent_name    TEXT,
  ai_title      TEXT,
  first_prompt  TEXT,
  last_prompt   TEXT,
  n_prompts     INTEGER NOT NULL DEFAULT 0,
  mtime         REAL NOT NULL,
  size          INTEGER NOT NULL,
  parsed_offset INTEGER NOT NULL DEFAULT 0,
  live_status   TEXT,
  live_name     TEXT
);
CREATE INDEX IF NOT EXISTS sessions_sid ON sessions(session_id);
CREATE TABLE IF NOT EXISTS models(
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT,
  small_model TEXT,
  base_url    TEXT,
  sort        INTEGER NOT NULL DEFAULT 100
);
CREATE TABLE IF NOT EXISTS settings(
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE INDEX IF NOT EXISTS sessions_mtime ON sessions(mtime);
CREATE TABLE IF NOT EXISTS places(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT,
  path       TEXT NOT NULL UNIQUE,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS term_events(
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  tab     TEXT NOT NULL,
  kind    TEXT NOT NULL,
  message TEXT,
  at      REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS node_places(
  session_id TEXT NOT NULL,
  place_id   INTEGER NOT NULL,
  PRIMARY KEY(session_id, place_id)
);
CREATE TABLE IF NOT EXISTS spaces(
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS labels(
  session_id TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  set_at     REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS placements(
  session_id TEXT NOT NULL,
  space      TEXT NOT NULL,
  x          REAL,
  y          REAL,
  added_at   REAL NOT NULL,
  PRIMARY KEY(session_id, space)
);
CREATE TABLE IF NOT EXISTS agents(
  agent_id     TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  parent_agent TEXT,
  kind         TEXT,
  description  TEXT,
  model        TEXT,
  background   INTEGER NOT NULL DEFAULT 0,
  finished     INTEGER NOT NULL DEFAULT 0,
  interrupted  INTEGER NOT NULL DEFAULT 0,
  started_at   REAL,
  last_at      REAL,
  prompt       TEXT,
  report       TEXT,
  path         TEXT NOT NULL,
  mtime        REAL NOT NULL,
  size         INTEGER NOT NULL,
  meta_mtime   REAL
);
CREATE INDEX IF NOT EXISTS agents_session ON agents(session_id);
"#;

/// 0.1's undirected edges(a<b) became directed links; `edges` stays as a compatibility view
const EDGES_COMPAT: &str = r#"
CREATE VIEW IF NOT EXISTS edges AS
  SELECT CASE WHEN src < dst THEN src ELSE dst END AS a,
         CASE WHEN src < dst THEN dst ELSE src END AS b,
         MIN(created_at) AS created_at
  FROM links GROUP BY 1, 2;
CREATE TRIGGER IF NOT EXISTS edges_ins INSTEAD OF INSERT ON edges BEGIN
  INSERT OR IGNORE INTO links(src, dst, created_at) VALUES(NEW.a, NEW.b, NEW.created_at);
  INSERT OR IGNORE INTO links(src, dst, created_at) VALUES(NEW.b, NEW.a, NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS edges_del INSTEAD OF DELETE ON edges BEGIN
  DELETE FROM links WHERE (src = OLD.a AND dst = OLD.b) OR (src = OLD.b AND dst = OLD.a);
END;
"#;

pub const DEFAULT_SPACE: &str = "main";
pub const DEFAULT_SETTINGS: &[(&str, &str)] = &[
    ("current_space", DEFAULT_SPACE),
    ("summary_model", "claude-haiku"),
    ("default_model", "claude"),
    ("or_small", "deepseek/deepseek-v4.1-flash-1017"),
    ("or_vision", "z-ai/glm-5.3-flash"),
    ("custom_base_url", ""),
];

pub fn newer_schema_message(v: i64) -> String {
    tr!(
        format!(
            "이 데이터(graph.sqlite)는 더 새 CtxGraph 가 만든 형식이에요 (데이터 v{v}, 이 버전 v{SCHEMA_VERSION}). \
             CtxGraph 를 업데이트해 주세요 — 그동안 데이터는 고치지 않아요."
        ),
        format!(
            "This data (graph.sqlite) was made by a newer CtxGraph (data v{v}, this version v{SCHEMA_VERSION}). \
             Please update CtxGraph — until then the data is left untouched."
        )
    )
}

pub fn schema_version(con: &Connection) -> Res<i64> {
    Ok(con.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

pub fn is_locked(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(f, _) if matches!(f.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked))
}

/// Switch to WAL. The very first switch can fail with "database is locked" without waiting when several
/// hooks open a new database at once, so retry briefly (WAL is stored in the file; later calls are no-ops).
pub fn set_wal(con: &Connection, wait: f64) -> Res<()> {
    let deadline = Instant::now() + Duration::from_secs_f64(wait);
    let mut delay = 0.01 + (std::process::id() % 7) as f64 * 0.003;
    loop {
        match con.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(())) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if !is_locked(&e) || Instant::now() + Duration::from_secs_f64(delay) > deadline {
                    return Err(e.into());
                }
                std::thread::sleep(Duration::from_secs_f64(delay));
                delay = (delay * 2.0).min(0.25);
            }
        }
    }
}

pub fn connect(create: bool) -> Res<Option<Connection>> {
    let db = paths::db_path();
    if !create && !db.exists() {
        return Ok(None);
    }
    std::fs::create_dir_all(paths::app_dir())?;
    let con = Connection::open(&db)?;
    con.busy_timeout(Duration::from_secs(5))?;
    let v = schema_version(&con)?;
    if v > SCHEMA_VERSION {
        return Err(Error::NewerSchema(v)); // never write to a format we don't know
    }
    set_wal(&con, 10.0)?;
    con.execute_batch(SCHEMA)?;
    crate::i18n::init_lang(Some(&con));
    migrate(&con)?;
    Ok(Some(con))
}

/// A fresh database in memory with the full schema (tests)
pub fn memory() -> Res<Connection> {
    let con = Connection::open_in_memory()?;
    con.execute_batch(SCHEMA)?;
    migrate(&con)?;
    Ok(con)
}

/// `connect()` for commands that need the database
pub fn open() -> Res<Connection> {
    connect(true)?.ok_or_else(|| Error::Exit("graph.sqlite".into()))
}

fn migrate(con: &Connection) -> Res<()> {
    let v = schema_version(con)?;
    if v < 1 {
        migrate_legacy(con)?; // 0.x databases and new ones → v1
        con.execute_batch("PRAGMA user_version=1")?;
    }
    if v < 2 {
        migrate_step(con, 2, v2_placements)?;
    }
    if v < 3 {
        migrate_step(con, 3, v3_labels)?;
    }
    seed_defaults(con)
}

/// v2: one conversation can sit in several workspaces — per-space positions move to placements
fn v2_placements(con: &Connection) -> Res<()> {
    con.execute(
        "INSERT OR IGNORE INTO placements(session_id, space, x, y, added_at) \
         SELECT session_id, COALESCE(space, ?), x, y, added_at FROM nodes",
        [DEFAULT_SPACE],
    )?;
    Ok(())
}

/// v3: user-given names belong to the conversation, not the node
fn v3_labels(con: &Connection) -> Res<()> {
    con.execute(
        "INSERT OR IGNORE INTO labels(session_id, label, set_at) \
         SELECT session_id, label, ? FROM nodes WHERE label IS NOT NULL AND TRIM(label)<>'' \
         AND label NOT IN ('새 대화', 'New Conversation')",
        [util::now()],
    )?;
    con.execute("UPDATE nodes SET label=NULL", [])?;
    Ok(())
}

fn migrate_step(con: &Connection, version: i64, step: fn(&Connection) -> Res<()>) -> Res<()> {
    con.execute_batch("BEGIN IMMEDIATE")?; // several hooks may open at once; migrate only once
    let r = (|| -> Res<()> {
        if schema_version(con)? < version {
            step(con)?;
            con.execute_batch(&format!("PRAGMA user_version={version}"))?;
            log(&format!("migrated graph.sqlite → v{version}"));
        }
        con.execute_batch("COMMIT")?;
        Ok(())
    })();
    if r.is_err() {
        let _ = con.execute_batch("ROLLBACK");
    }
    r
}

fn table_type(con: &Connection, name: &str) -> Res<Option<String>> {
    Ok(con
        .query_row("SELECT type FROM sqlite_master WHERE name=?", [name], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten())
}

fn columns(con: &Connection, table: &str) -> Res<Vec<String>> {
    let mut st = con.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = st.query_map([], |r| r.get::<_, String>(1))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Ignore "already done by another process" failures, like the Python version's `except OperationalError`
fn soft(r: rusqlite::Result<usize>) -> Res<()> {
    match r {
        Ok(_) | Err(rusqlite::Error::SqliteFailure(_, _)) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// v1 baseline: columns and tables that grew with "add if missing" during 0.x. Safe to run concurrently.
fn migrate_legacy(con: &Connection) -> Res<()> {
    let kind = table_type(con, "edges")?;
    if kind.as_deref() == Some("table") {
        con.execute_batch("BEGIN IMMEDIATE")?;
        let r = (|| -> Res<()> {
            if table_type(con, "edges")?.as_deref() == Some("table") {
                con.execute_batch(
                    "INSERT OR IGNORE INTO links SELECT a, b, created_at FROM edges;
                     INSERT OR IGNORE INTO links SELECT b, a, created_at FROM edges;
                     DROP TABLE edges;",
                )?;
            }
            con.execute_batch("COMMIT")?;
            Ok(())
        })();
        if r.is_err() {
            let _ = con.execute_batch("ROLLBACK");
            return r;
        }
        log("migrated edges → links (기존 연결은 양방향)");
    }
    if kind.is_none() || kind.as_deref() == Some("table") {
        con.execute_batch(EDGES_COMPAT)?;
    }
    let cols = columns(con, "nodes")?;
    let has = |c: &str| cols.iter().any(|x| x == c);
    if !has("model_id") {
        soft(con.execute("ALTER TABLE nodes ADD COLUMN model_id TEXT", []))?;
    }
    if !has("write_limited") {
        soft(con.execute("ALTER TABLE nodes ADD COLUMN write_limited INTEGER NOT NULL DEFAULT 0", []))?;
    }
    if !has("write_strict") {
        soft(con.execute("ALTER TABLE nodes ADD COLUMN write_strict INTEGER NOT NULL DEFAULT 0", []))?;
    }
    if !has("space") {
        soft(con.execute("ALTER TABLE nodes ADD COLUMN space TEXT", []))?;
    }
    if !has("summary_src_at") {
        if con.execute("ALTER TABLE nodes ADD COLUMN summary_src_at REAL", []).is_ok() {
            let rows = query(con, "SELECT session_id, transcript_path, summary_src_size FROM nodes WHERE summary_version>0", [])?;
            for r in rows {
                let tp = r.s("transcript_path").filter(|s| !s.is_empty()).unwrap_or_else(|| "/nonexistent".into());
                if let Some(ts) = last_timestamp(Path::new(&tp), r.i("summary_src_size")) {
                    if ts != 0.0 {
                        con.execute("UPDATE nodes SET summary_src_at=? WHERE session_id=?", rusqlite::params![ts, r.s("session_id")])?;
                    }
                }
            }
        }
    }
    if table_type(con, "summary_runs")?.is_none() {
        let made = con.execute_batch(
            "CREATE TABLE summary_runs(at REAL NOT NULL, sid TEXT, model TEXT, ok INTEGER NOT NULL, \
             secs REAL, in_chars INTEGER, out_chars INTEGER, incremental INTEGER);
             CREATE INDEX summary_runs_at ON summary_runs(at);",
        );
        if made.is_ok() {
            crate::summary::backfill_summary_runs(con);
        }
    }
    let icols = columns(con, "injections")?;
    if !icols.iter().any(|c| c == "src_at") {
        if con.execute("ALTER TABLE injections ADD COLUMN src_at REAL", []).is_ok() {
            soft(con.execute(
                "UPDATE injections SET src_at=(SELECT n.summary_src_at FROM nodes n WHERE \
                 n.session_id=injections.source AND n.summary_version=injections.version)",
                [],
            ))?;
        }
    }
    Ok(())
}

pub fn builtin_models() -> Vec<(String, String, &'static str, Option<&'static str>, i64)> {
    let sub = tr!("구독", "subscription");
    vec![
        ("claude".into(), tr!("Claude (구독 · 기본 모델)", "Claude (subscription · default model)"), "subscription", None, 0),
        ("claude-opus".into(), format!("Claude Opus ({sub})"), "subscription", Some("opus"), 1),
        ("claude-sonnet".into(), format!("Claude Sonnet ({sub})"), "subscription", Some("sonnet"), 2),
        ("claude-haiku".into(), format!("Claude Haiku ({sub})"), "subscription", Some("haiku"), 3),
    ]
}

/// Default workspace, models and settings (recreated if deleted)
fn seed_defaults(con: &Connection) -> Res<()> {
    con.execute(
        "INSERT OR IGNORE INTO spaces(id, name, sort, created_at) VALUES(?,?,0,?)",
        rusqlite::params![DEFAULT_SPACE, tr!("기본", "Main"), util::now()],
    )?;
    for (id, name, provider, model, sort) in builtin_models() {
        con.execute(
            "INSERT OR IGNORE INTO models(id, name, provider, model, small_model, base_url, sort) VALUES(?,?,?,?,?,?,?)",
            rusqlite::params![id, name, provider, model, None::<String>, None::<String>, sort],
        )?;
    }
    for (k, v) in DEFAULT_SETTINGS {
        con.execute("INSERT OR IGNORE INTO settings(key, value) VALUES(?,?)", [k, v])?;
    }
    Ok(())
}

// ── rows ──

pub type Row = Map<String, Value>;

pub fn vref_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(_) => Value::Null,
    }
}

/// Bind a JSON value the way Python's sqlite3 binds the equivalent Python value
pub fn sql(v: Option<&Value>) -> SqlValue {
    match v {
        None | Some(Value::Null) => SqlValue::Null,
        Some(Value::Bool(b)) => SqlValue::Integer(*b as i64),
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) => SqlValue::Integer(i),
            None => SqlValue::Real(n.as_f64().unwrap_or(0.0)),
        },
        Some(Value::String(s)) => SqlValue::Text(s.clone()),
        Some(other) => SqlValue::Text(crate::pyjson::dumps(other)),
    }
}

/// `con.execute(sql, params).fetchall()` with dict-like rows
pub fn query<P: Params>(con: &Connection, sql: &str, params: P) -> Res<Vec<Row>> {
    let mut st = con.prepare(sql)?;
    let names: Vec<String> = st.column_names().map(|s| s.to_string()).collect();
    let rows = st.query_map(params, |r| {
        let mut m = Map::new();
        for (i, n) in names.iter().enumerate() {
            m.insert(n.clone(), vref_json(r.get_ref(i)?));
        }
        Ok(m)
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn query_one<P: Params>(con: &Connection, sql: &str, params: P) -> Res<Option<Row>> {
    Ok(query(con, sql, params)?.into_iter().next())
}

/// First column of every row as text
pub fn column<P: Params>(con: &Connection, sql: &str, params: P) -> Res<Vec<String>> {
    Ok(query(con, sql, params)?
        .into_iter()
        .filter_map(|r| r.values().next().map(|v| util::py_str(Some(v))))
        .collect())
}

pub trait RowExt {
    fn s(&self, k: &str) -> Option<String>;
    fn f(&self, k: &str) -> Option<f64>;
    fn i(&self, k: &str) -> i64;
    fn t(&self, k: &str) -> bool;
}

impl RowExt for Row {
    fn s(&self, k: &str) -> Option<String> {
        match self.get(k) {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Number(n)) => Some(crate::pyjson::number(n)),
            _ => None,
        }
    }
    fn f(&self, k: &str) -> Option<f64> {
        self.get(k).and_then(Value::as_f64)
    }
    fn i(&self, k: &str) -> i64 {
        match self.get(k) {
            Some(Value::Number(n)) => n.as_i64().unwrap_or_else(|| n.as_f64().unwrap_or(0.0) as i64),
            _ => 0,
        }
    }
    fn t(&self, k: &str) -> bool {
        truthy(self.get(k))
    }
}

// ── common lookups ──

pub fn setting(con: &Connection, key: &str) -> Res<String> {
    let v = query_one(con, "SELECT value FROM settings WHERE key=?", [key])?.and_then(|r| match r.get("value") {
        None | Some(Value::Null) => None,
        Some(v) => Some(util::py_str(Some(v))),
    });
    Ok(match v {
        Some(v) => v,
        None => DEFAULT_SETTINGS.iter().find(|(k, _)| *k == key).map(|(_, v)| v.to_string()).unwrap_or_default(),
    })
}

pub fn node(con: &Connection, sid: &str) -> Res<Option<Row>> {
    query_one(con, "SELECT * FROM nodes WHERE session_id=?", [sid])
}

/// Conversations whose context flows into sid (src → sid)
pub fn sources_of(con: &Connection, sid: &str) -> Res<Vec<String>> {
    column(con, "SELECT src FROM links WHERE dst=? ORDER BY created_at", [sid])
}

/// Conversations that receive sid's context (sid → dst)
pub fn targets_of(con: &Connection, sid: &str) -> Res<Vec<String>> {
    column(con, "SELECT dst FROM links WHERE src=? ORDER BY created_at", [sid])
}

/// Conversation name: user label → Claude Code /rename → automatic title → first message
pub fn title_of(con: &Connection, sid: &str, label: Option<&str>) -> Res<String> {
    if let Some(l) = label.filter(|l| !l.is_empty()) {
        return Ok(l.to_string());
    }
    if let Some(r) = query_one(con, "SELECT label FROM labels WHERE session_id=?", [sid])? {
        if let Some(l) = r.s("label").filter(|l| !l.is_empty()) {
            return Ok(l);
        }
    }
    if let Some(r) = query_one(
        con,
        "SELECT agent_name, ai_title, first_prompt FROM sessions WHERE session_id=? ORDER BY mtime DESC LIMIT 1",
        [sid],
    )? {
        for k in ["agent_name", "ai_title"] {
            if let Some(v) = r.s(k).filter(|v| !v.is_empty()) {
                return Ok(v);
            }
        }
        if let Some(v) = r.s("first_prompt").filter(|v| !v.is_empty()) {
            return Ok(one_line(&v, 60));
        }
    }
    Ok(util::cprefix(sid, 8).to_string())
}
