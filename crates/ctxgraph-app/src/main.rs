// Hide the console window on Windows release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! CtxGraph for every OS (Tauri). The same graph the Mac app shows — graph, inspector, workspaces, search —
//! read straight from graph.sqlite through the ctxgraph crate (the same code the hooks run), so nothing here
//! can drift from what gets injected. Step 3 adds terminal tabs (term.rs); the graph itself is still read-only.

mod edit;
mod menu;
mod prefs;
mod setup;
mod term;
mod update;

use ctxgraph::db::{self, RowExt};
use ctxgraph::error::Error;
use ctxgraph::{inject, paths, scan, util};
use rusqlite::Connection;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Mutex;

struct App {
    con: Mutex<Option<Connection>>,
    /// transcript → (size, from, has new messages): FlowStatus.hasNewMessages in the Mac app
    fresh: Mutex<HashMap<String, (i64, i64, bool)>>,
    /// graph.sqlite has a newer format than this build understands (shown, never written)
    newer: Mutex<Option<i64>>,
}

type Out<T> = Result<T, String>;

fn err(e: Error) -> String {
    e.to_string()
}

impl App {
    /// The open database (created and migrated on first use, like `ctxgraph init`)
    fn with<T>(&self, f: impl FnOnce(&Connection) -> ctxgraph::error::Res<T>) -> Out<T> {
        let mut g = self.con.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            match db::connect(true) {
                Ok(c) => *g = c,
                Err(Error::NewerSchema(v)) => {
                    *self.newer.lock().unwrap_or_else(|e| e.into_inner()) = Some(v);
                    let c = Connection::open_with_flags(paths::db_path(), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                        .map_err(|e| e.to_string())?;
                    *g = Some(c);
                }
                Err(e) => return Err(err(e)),
            }
        }
        let con = g.as_ref().ok_or_else(|| "graph.sqlite".to_string())?;
        f(con).map_err(err)
    }
}

/// After the summary read up to `from`, did a person or Claude write anything? (tool results and metadata
/// lines don't count). Same test as the Mac app.
fn has_new(cache: &mut HashMap<String, (i64, i64, bool)>, id: &str, path: &str, from: i64, size: i64) -> bool {
    if size <= from {
        return false;
    }
    if let Some(&(s, f, v)) = cache.get(id)
        && s == size
        && f == from
    {
        return v;
    }
    let mut found = size - from > 4_000_000; // too much appended: count it as new without reading
    if !found && let Ok(mut fh) = std::fs::File::open(path) {
        let mut buf = Vec::with_capacity((size - from) as usize);
        if fh.seek(SeekFrom::Start(from as u64)).is_ok() && fh.take((size - from) as u64).read_to_end(&mut buf).is_ok() {
            found = buf.split(|b| *b == b'\n').any(|line| {
                let s = String::from_utf8_lossy(line);
                (s.contains("\"type\":\"user\"") && !s.contains("\"tool_result\"") && !s.contains("\"isMeta\":true"))
                    || (s.contains("\"type\":\"assistant\"") && s.contains("\"type\":\"text\""))
            });
        }
    }
    cache.insert(id.to_string(), (size, from, found));
    found
}

fn rows(con: &Connection, sql: &str) -> ctxgraph::error::Res<Value> {
    Ok(Value::Array(db::query(con, sql, [])?.into_iter().map(Value::Object).collect()))
}

/// Model profiles with `ready`: usable now (GraphStore.isReady — the subscription always; an API provider
/// needs its key in keys.json and a model name; a custom endpoint also a base URL)
fn models_with_ready(con: &Connection) -> ctxgraph::error::Res<Value> {
    let keys = ctxgraph::models::load_keys();
    let custom_url = db::setting(con, "custom_base_url").unwrap_or_default();
    let list = db::query(con, "SELECT id, name, provider, model, small_model, base_url, sort FROM models ORDER BY sort, name", [])?;
    Ok(Value::Array(
        list.into_iter()
            .map(|mut m| {
                let get = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                let (prov, model, url) = (get("provider"), get("model"), get("base_url"));
                let key = keys.get(&prov).and_then(Value::as_str).is_some_and(|k| !k.is_empty());
                let ready = prov == "subscription"
                    || (key && !model.is_empty() && (prov != "custom" || !url.is_empty() || !custom_url.is_empty()));
                m.insert("ready".into(), json!(ready));
                Value::Object(m)
            })
            .collect(),
    ))
}

/// Everything the graph needs, read every 2 s (sessions are read separately, after each scan)
#[tauri::command]
async fn snapshot(app: tauri::State<'_, App>) -> Out<Value> {
    snapshot_of(&app)
}

fn snapshot_of(app: &App) -> Out<Value> {
    let mut cache = app.fresh.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let out = app.with(|con| {
        let version = db::schema_version(con)?;
        let nodes = db::query(
            con,
            "SELECT session_id, transcript_path, cwd, label, x, y, summary, delta, summary_version, summary_at, \
             summary_error, job_started_at, summarizing_at, model_id, write_limited, write_strict, \
             COALESCE(space, 'main') AS space, summary_src_size, summary_src_at FROM nodes ORDER BY added_at",
            [],
        )?;
        let links = db::query(con, "SELECT src, dst FROM links ORDER BY created_at", [])?;
        // the sending side's transcript: size, mtime, and whether it has new conversation since the summary
        let senders: std::collections::HashSet<String> = links.iter().filter_map(|l| l.s("src")).collect();
        let mut activity = Map::new();
        for n in &nodes {
            let id = n.s("session_id").unwrap_or_default();
            if !senders.contains(&id) {
                continue;
            }
            let path = n.s("transcript_path").unwrap_or_default();
            let Ok(m) = std::fs::metadata(&path) else { continue };
            let size = m.len() as i64;
            let fresh = has_new(&mut cache, &id, &path, n.i("summary_src_size"), size);
            activity.insert(id, json!({"size": size, "mtime": util::mtime(&m), "has_new": fresh}));
        }
        let mut places = Vec::new();
        for mut p in db::query(con, "SELECT id, name, path FROM places ORDER BY sort, id", [])? {
            let exists = std::path::Path::new(&p.s("path").unwrap_or_default()).exists();
            p.insert("exists".into(), json!(exists));
            places.push(Value::Object(p));
        }
        let settings: Map<String, Value> = db::query(con, "SELECT key, value FROM settings", [])?
            .into_iter()
            .map(|r| (r.s("key").unwrap_or_default(), r.get("value").cloned().unwrap_or(Value::Null)))
            .collect();
        Ok(json!({
            "now": util::now(),
            "schema": version,
            "nodes": nodes,
            "spaces": rows(con, "SELECT id, name, sort FROM spaces ORDER BY sort, created_at")?,
            "placements": rows(con, "SELECT session_id, space, x, y FROM placements ORDER BY added_at")?,
            "labels": if version >= 3 { rows(con, "SELECT session_id, label FROM labels")? } else { json!([]) },
            "links": links,
            "injections": rows(con, "SELECT target, source, version, at, src_at FROM injections")?,
            "agents": rows(con, "SELECT agent_id, session_id, parent_agent, kind, description, model, background, finished, \
                                 interrupted, started_at, last_at, mtime, path FROM agents ORDER BY started_at, agent_id")?,
            "places": places,
            "node_places": rows(con, "SELECT session_id, place_id FROM node_places")?,
            "models": models_with_ready(con)?,
            "settings": settings,
            "activity": activity,
        }))
    });
    *app.fresh.lock().unwrap_or_else(|e| e.into_inner()) = cache;
    out
}

#[tauri::command]
async fn sessions(app: tauri::State<'_, App>) -> Out<Value> {
    sessions_of(&app)
}

fn sessions_of(app: &App) -> Out<Value> {
    app.with(|con| {
        rows(
            con,
            "SELECT session_id, path, cwd, agent_name, ai_title, first_prompt, last_prompt, n_prompts, mtime, live_status \
             FROM sessions ORDER BY mtime DESC",
        )
    })
}

/// Re-read ~/.claude/projects into the sessions cache (`ctxgraph scan`), on its own connection so the graph
/// keeps refreshing meanwhile
#[tauri::command]
async fn rescan(app: tauri::State<'_, App>) -> Out<i64> {
    if app.newer.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Ok(0); // never write to a database from a newer version
    }
    tauri::async_runtime::spawn_blocking(|| {
        let con = db::open().map_err(err)?;
        scan::scan(&con).map_err(err)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What the next message in this conversation would receive (`ctxgraph preview`, writes nothing)
#[tauri::command]
async fn preview(app: tauri::State<'_, App>, sid: String) -> Out<Value> {
    app.with(|con| Ok(Value::Object(inject::preview_injection(con, &sid)?)))
}

#[tauri::command]
async fn agent_detail(app: tauri::State<'_, App>, id: String) -> Out<Value> {
    app.with(|con| {
        Ok(db::query_one(con, "SELECT prompt, report FROM agents WHERE agent_id=?", [&id])?.map(Value::Object).unwrap_or(Value::Null))
    })
}

#[tauri::command]
async fn env(handle: tauri::AppHandle, app: tauri::State<'_, App>) -> Out<Value> {
    let mut v = env_of(&app)?;
    // the version updates compare with (tauri.conf.json, which the installer build may set), and whether they can run
    v["version"] = json!(handle.package_info().version.to_string());
    v["can_update"] = json!(update::can_update());
    Ok(v)
}

fn env_of(app: &App) -> Out<Value> {
    let test: Map<String, Value> = ["CTXGRAPH_SELECT", "CTXGRAPH_SELECT_EDGE", "CTXGRAPH_SELECT_AGENT", "CTXGRAPH_EXPAND_AGENTS", "CTXGRAPH_TEST_ACTIONS",
                                   "CTXGRAPH_SLEEP_CHECK", "CTXGRAPH_SLOWMO"]
        .iter()
        .filter_map(|k| paths::env_nonempty(k).map(|v| (k.to_string(), Value::String(v))))
        .collect();
    let open = app.with(|_| Ok(())).err();
    Ok(json!({
        "lang": ctxgraph::i18n::lang(),
        "home": util::path_str(&paths::home()),
        "sep": std::path::MAIN_SEPARATOR.to_string(),
        "data": util::path_str(&paths::app_dir()),
        "schema": ctxgraph::SCHEMA_VERSION,
        "newer": *app.newer.lock().unwrap_or_else(|e| e.into_inner()),
        "error": open,
        "version": env!("CARGO_PKG_VERSION"),
        "test_dump": std::env::var_os("CTXGRAPH_TEST_DUMP").is_some(),
        // screen checks, same switches as the Mac app: start with this node / link / agent selected, agents expanded
        "test": test,
    }))
}

/// Screen check: with CTXGRAPH_TEST_DUMP=<file> the page sends what it drew once, we write it there and quit
#[tauri::command]
fn test_dump(app: tauri::AppHandle, text: String) -> Out<()> {
    let Some(path) = std::env::var_os("CTXGRAPH_TEST_DUMP") else { return Ok(()) };
    std::fs::write(path, text).map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

/// The UI language when CTXGRAPH_LANG isn't given: the OS's preferred language (Korean or English)
fn system_lang() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        if let Ok(o) = std::process::Command::new("/usr/bin/defaults").args(["read", "-g", "AppleLanguages"]).output() {
            let s = String::from_utf8_lossy(&o.stdout);
            if let Some(first) = s.split(['"', ',', '(', ')', '\n', ' ']).find(|t| !t.trim().is_empty()) {
                return if first.trim().to_lowercase().starts_with("ko") { "ko" } else { "en" };
            }
        }
    }
    #[cfg(windows)]
    {
        unsafe extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        // LANGID: low 10 bits = primary language, 0x12 = Korean
        return if unsafe { GetUserDefaultUILanguage() } & 0x3ff == 0x12 { "ko" } else { "en" };
    }
    #[allow(unreachable_code)]
    {
        let v = ["LC_ALL", "LC_MESSAGES", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|s| !s.is_empty()));
        if v.is_some_and(|s| s.to_lowercase().starts_with("ko")) { "ko" } else { "en" }
    }
}

/// `ctxgraph-app --dump`: everything the window would load, as one JSON (for the browser preview and tests)
fn dump(app: &App) -> Out<Value> {
    let snap = snapshot_of(app)?;
    let mut previews = Map::new();
    let mut details = Map::new();
    app.with(|con| {
        for n in snap["nodes"].as_array().into_iter().flatten() {
            let id = n["session_id"].as_str().unwrap_or_default();
            if !db::sources_of(con, id)?.is_empty() {
                previews.insert(id.to_string(), Value::Object(inject::preview_injection(con, id)?));
            }
        }
        for a in snap["agents"].as_array().into_iter().flatten() {
            let id = a["agent_id"].as_str().unwrap_or_default();
            if let Some(r) = db::query_one(con, "SELECT prompt, report FROM agents WHERE agent_id=?", [id])? {
                details.insert(id.to_string(), Value::Object(r));
            }
        }
        Ok(())
    })?;
    Ok(json!({"env": env_of(app)?, "snapshot": snap, "sessions": sessions_of(app)?,
              "previews": previews, "agent_details": details}))
}

/// macOS: a window that is never shown makes WebKit treat the page as hidden, and after a few seconds it stops
/// its timers and lets the process nap, so a screen check with long waits would never finish. Order the window
/// in instead, but invisible: no alpha, click-through, off every display, without activating the app.
#[cfg(target_os = "macos")]
mod offscreen {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;

    pub fn keep_awake(w: &tauri::WebviewWindow) {
        let _ = w.set_position(tauri::LogicalPosition::new(-30000.0, -30000.0));
        if let Ok(ns) = w.ns_window() {
            let win = ns.cast::<AnyObject>();
            unsafe {
                let _: () = msg_send![win, setAlphaValue: 0.0f64];
                let _: () = msg_send![win, setIgnoresMouseEvents: true];
                let _: () = msg_send![win, orderFrontRegardless];
            }
        }
        // off every display still counts as covered: tell WebKit not to look (private, test runs only)
        let _ = w.with_webview(|wv| unsafe {
            let view = wv.inner().cast::<AnyObject>();
            let sel = objc2::sel!(_setWindowOcclusionDetectionEnabled:);
            let has: bool = msg_send![view, respondsToSelector: sel];
            if has {
                let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: false];
            }
        });
        // and no App Nap for this process (NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical)
        unsafe {
            let info: *mut AnyObject = msg_send![objc2::class!(NSProcessInfo), processInfo];
            let reason = NSString::from_str("CtxGraph screen check");
            let opts: u64 = 0x00EF_FFFF | 0xFF_0000_0000;
            let token: *mut AnyObject = msg_send![info, beginActivityWithOptions: opts, reason: &*reason];
            let _: *mut AnyObject = msg_send![token, retain];   // held until the process ends
        }
    }
}

fn main() {
    // `pty …`: this binary is also the terminal holder (see term.rs). First, before any thread exists:
    // the holder forks.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("pty") {
        std::process::exit(ctxgraph::pty::cli(&args[1..]));
    }
    // language: CTXGRAPH_LANG, else settings.lang (what the Mac app chose), else the OS language.
    // Never set CTXGRAPH_LANG here: the backend saves that into the shared settings.lang.
    if paths::env_nonempty("CTXGRAPH_LANG").is_none() {
        ctxgraph::i18n::set_default(system_lang());
    }
    ctxgraph::i18n::init_lang(None);
    setup::init();
    let state = App { con: Mutex::new(None), fresh: Mutex::new(HashMap::new()), newer: Mutex::new(None) };
    if args.first().map(String::as_str) == Some("--dump") {
        // `--dump <file>` writes the file (a Windows GUI build may have no stdout), `--dump` prints
        let out = dump(&state).map(|v| serde_json::to_string_pretty(&v).unwrap_or_default());
        let res = match (out, args.get(1)) {
            (Ok(text), Some(path)) => std::fs::write(path, text + "\n").map_err(|e| e.to_string()),
            (Ok(text), None) => {
                println!("{text}");
                Ok(())
            }
            (Err(e), _) => Err(e),
        };
        if let Err(e) = res {
            eprintln!("{e}");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .on_menu_event(menu::forward)
        .manage(state)
        .manage(term::Terms::default())
        .manage(update::Pending::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            snapshot,
            sessions,
            rescan,
            preview,
            agent_detail,
            env,
            test_dump,
            term::term_open,
            term::term_input,
            term::term_resize,
            term::term_close,
            term::term_detach,
            term::term_list,
            term::term_info,
            term::term_move_here,
            term::tabs_load,
            term::tabs_save,
            setup::setup_status,
            setup::hooks_set,
            setup::usage,
            setup::set_setting,
            edit::edit,
            edit::needs_summary,
            edit::summarize,
            edit::new_session_id,
            menu::popup_menu,
            prefs::set_key,
            prefs::test_model,
            prefs::import_orc,
            prefs::prefs_info,
            prefs::pick_folders,
            prefs::reveal,
            term::sleep_candidates,
            prefs::term_font_data,
            update::update_check,
            update::update_install
        ])
        .setup(|app| {
            use tauri::Manager;
            #[cfg(target_os = "macos")]
            if std::env::var_os("CTXGRAPH_OFFSCREEN").is_some() {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);   // no Dock icon, never takes focus
            }
            if let Some(w) = app.get_webview_window("main") {
                // screen checks: CTXGRAPH_WINDOW_SIZE=1280x800
                if let Some((w0, h0)) = std::env::var("CTXGRAPH_WINDOW_SIZE").ok().and_then(|s| {
                    let (a, b) = s.split_once('x')?;
                    Some((a.parse::<f64>().ok()?, b.parse::<f64>().ok()?))
                }) {
                    let _ = w.set_size(tauri::LogicalSize::new(w0, h0));
                }
                // CTXGRAPH_OFFSCREEN=1: nothing on screen (the page still loads and runs; see CTXGRAPH_TEST_DUMP)
                if std::env::var_os("CTXGRAPH_OFFSCREEN").is_none() {
                    let _ = w.show();
                } else {
                    #[cfg(target_os = "macos")]
                    offscreen::keep_awake(&w);
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running CtxGraph");
}
