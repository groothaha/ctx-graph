//! Terminal tabs (step 3). A tab is a conversation (Claude Code resumed in it) or a plain shell. Each runs
//! inside a holder (ctxgraph::pty) so it outlives the app: quitting only lets go of the holder, and the next
//! start attaches again and gets the screen back. Closing a tab is the only thing that ends the program.
//!
//! Holders speak ctxpty.py's protocol and use the same socket folder, so on a Mac this app and the Swift app
//! see each other's tabs. The tab list itself is this app's own file (tabs-cross.json).

use crate::{App, Out};
use ctxgraph::pty::{self, Client, Launch, OpenError};
use ctxgraph::{paths, procs, util};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;
use tauri::ipc::{Channel, InvokeResponseBody};

#[derive(Default)]
pub struct Terms {
    tabs: Mutex<HashMap<String, Arc<Client>>>,
}

impl Terms {
    fn get(&self, id: &str) -> Option<Arc<Client>> {
        self.tabs.lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned()
    }

    fn take(&self, id: &str) -> Option<Arc<Client>> {
        self.tabs.lock().unwrap_or_else(|e| e.into_inner()).remove(id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReq {
    id: String,
    /// "claude" or "shell"
    kind: String,
    cwd: String,
    #[serde(default)]
    model: Option<String>,
    /// a conversation that has no transcript yet (--session-id instead of --resume)
    #[serde(default)]
    is_new: bool,
    rows: u16,
    cols: u16,
    /// a restored tab: attach if its holder still runs, otherwise report it dormant
    #[serde(default)]
    attach_only: bool,
    /// skip the "open in another terminal" check (it was just moved here)
    #[serde(default)]
    here: bool,
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Out<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// Open a tab's terminal: attach to its holder, or start one with Claude or a shell in it.
/// Frames go to `ch` as raw bytes: the kind (F fresh, R redraw, O output, X exit code, D attached elsewhere,
/// 0 closed) followed by the payload.
/// Returns {state: running, fresh, scope} | {state: dormant} | {state: away} (shown in another window) |
/// {state: failed, message} | {state: elsewhere, pid, busy} (open in another terminal).
#[tauri::command]
pub async fn term_open(handle: tauri::AppHandle, req: OpenReq, ch: Channel<InvokeResponseBody>) -> Out<Value> {
    blocking(move || open(&handle, req, ch)).await?
}

fn open(h: &tauri::AppHandle, req: OpenReq, ch: Channel<InvokeResponseBody>) -> Out<Value> {
    let sock = pty::sock_path(&req.id);
    // running already (from before a restart, or opened by the Mac app): attach to it
    if let Some(meta) = pty::probe(&sock) {
        if req.attach_only && meta.get("attached").and_then(Value::as_bool) == Some(true) {
            // another window (the Mac app, say) shows it now: offer to bring it here instead of taking it
            return Ok(json!({"state": "away"}));
        }
        match pty::open(&sock, None) {
            Ok((c, _)) => {
                start(h, &req, c, ch, false)?;
                return Ok(json!({"state": "running", "fresh": false, "scope": meta.get("scope"), "alive": meta.get("alive")}));
            }
            Err(OpenError::NoHolder) => {} // it ended just now
            Err(OpenError::Failed(m)) => return Ok(json!({"state": "failed", "message": m})),
        }
    }
    if req.attach_only {
        return Ok(json!({"state": "dormant"}));
    }
    let cwd = existing_dir(&req.cwd);
    let shell = req.kind == "shell";
    let model = req.model.clone().filter(|m| !m.is_empty()).unwrap_or_else(|| "claude".into());
    let (argv, meta, extra, scope) = if shell {
        let meta = json!({"session": req.id, "kind": "shell", "cwd": util::path_str(&cwd), "model": "shell"});
        (shell_argv(), meta, Map::new(), None)
    } else {
        if !req.is_new
            && !req.here
            && let Some(s) = procs::live_sessions().get(&req.id)
            && let Some(pid) = s.get("pid").and_then(Value::as_i64)
            && process_alive(pid)
        {
            // the same conversation is open in another terminal: two Claudes on one transcript would clash
            return Ok(json!({"state": "elsewhere", "pid": pid, "busy": s.get("status").and_then(Value::as_str) == Some("busy")}));
        }
        let app = h.state::<App>();
        let spec = match app.with(|con| ctxgraph::cli::launch_spec(con, Some(&model), Some(&req.id))) {
            Ok(s) => s,
            Err(e) => return Ok(json!({"state": "failed", "message": e})),
        };
        if let Some(e) = spec.get("error").and_then(Value::as_str) {
            return Ok(json!({"state": "failed", "message": e}));
        }
        let skip = app.with(|con| db_setting(con, "skip_permissions")).ok().flatten().as_deref() == Some("1");
        let scope = spec.get("scope").and_then(Value::as_str).unwrap_or("none").to_string();
        let meta = json!({"session": req.id, "kind": "claude", "cwd": util::path_str(&cwd), "model": model,
                          "isNew": req.is_new, "scope": scope});
        let extra = spec.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
        (claude_argv(&req, &spec, skip), meta, extra, Some(scope))
    };
    let env = tab_env(&req.id, &extra);
    let holder = holder_cmd();
    let meta = meta.to_string();
    let launch = Launch { holder: &holder, meta: &meta, argv: &argv, cwd: Some(&cwd), env: Some(&env), rows: req.rows, cols: req.cols };
    match pty::open(&sock, Some(&launch)) {
        Ok((c, fresh)) => {
            start(h, &req, c, ch, fresh)?;
            Ok(json!({"state": "running", "fresh": fresh, "scope": scope}))
        }
        Err(OpenError::NoHolder) => Ok(json!({"state": "dormant"})),
        Err(OpenError::Failed(m)) => Ok(json!({"state": "failed", "message": m})),
    }
}

/// Attach and pass the holder's frames to the page until it lets go of us
fn start(h: &tauri::AppHandle, req: &OpenReq, c: Client, ch: Channel<InvokeResponseBody>, fresh: bool) -> Out<()> {
    let c = Arc::new(c);
    // F first: whether this holder was just started. A redraw of an older screen can hold terminal
    // queries whose answers must not reach the program as typing (the page drops them, like ctxpty.py)
    let _ = ch.send(InvokeResponseBody::Raw(vec![b'F', fresh as u8]));
    c.attach(req.rows.max(2), req.cols.max(10)).map_err(|e| e.to_string())?;
    let terms = h.state::<Terms>();
    if let Some(old) = terms.tabs.lock().unwrap_or_else(|e| e.into_inner()).insert(req.id.clone(), c.clone()) {
        old.detach();
    }
    let (h, id) = (h.clone(), req.id.clone());
    std::thread::spawn(move || {
        for (k, p) in c.frames() {
            let mut m = Vec::with_capacity(p.len() + 1);
            m.push(k);
            m.extend_from_slice(&p);
            if ch.send(InvokeResponseBody::Raw(m)).is_err() {
                break;
            }
            if k == b'X' || k == b'D' {
                break; // the holder is done with us (a Windows pipe closes only when both ends let go)
            }
        }
        let _ = ch.send(InvokeResponseBody::Raw(vec![0]));
        let terms = h.state::<Terms>();
        let mut g = terms.tabs.lock().unwrap_or_else(|e| e.into_inner());
        if g.get(&id).is_some_and(|x| Arc::ptr_eq(x, &c)) {
            g.remove(&id);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn term_input(terms: tauri::State<'_, Terms>, id: String, data: String) {
    if let Some(c) = terms.get(&id) {
        let _ = c.input(data.as_bytes());
    }
}

#[tauri::command]
pub fn term_resize(terms: tauri::State<'_, Terms>, id: String, rows: u16, cols: u16) {
    if let Some(c) = terms.get(&id)
        && rows > 1
        && cols > 1
    {
        let _ = c.resize(rows, cols);
    }
}

/// Closing a tab: end its program (the only place that does)
#[tauri::command]
pub async fn term_close(handle: tauri::AppHandle, id: String) -> Out<()> {
    blocking(move || {
        let _ = handle.state::<Terms>().take(&id);
        pty::kill(&pty::sock_path(&id));
    })
    .await
}

/// Let go of a tab's holder and leave it running
#[tauri::command]
pub fn term_detach(terms: tauri::State<'_, Terms>, id: String) {
    if let Some(c) = terms.take(&id) {
        c.detach();
    }
}

/// Holders running now (also ones this app has no tab for, so nothing keeps running unseen)
#[tauri::command]
pub async fn term_list() -> Out<Value> {
    blocking(|| Value::Array(pty::list(&pty::pty_dir()))).await
}

/// What runs under one tab's program: `procs` (processes below the shell) and listening `ports`.
/// Closing a shell that still runs something asks first, like the Mac app.
#[tauri::command]
pub async fn term_info(id: String) -> Out<Value> {
    blocking(move || {
        pty::info(&pty::pty_dir())
            .into_iter()
            .find(|m| m.get("session").and_then(Value::as_str) == Some(id.as_str()))
            .unwrap_or(Value::Null)
    })
    .await
}

/// Of these Claude tabs (open here, not on screen), the ones idle long enough to end (the Mac app's sleepIdle):
/// Claude idle, no message for `hours`, no tool command running, no schedule in the last 7 days.
/// The page then ends them; the tab and the card stay, and choosing the tab resumes the conversation.
#[tauri::command]
pub async fn sleep_candidates(ids: Vec<String>, hours: f64) -> Out<Value> {
    blocking(move || ctxgraph::sleep::sleep_candidates(&ids, hours, None)).await
}

/// "Move here": end the Claude that has this conversation open in another terminal (its transcript is
/// already saved), so it can be resumed in a tab. true = it's gone.
#[tauri::command]
pub async fn term_move_here(pid: i64) -> Out<bool> {
    blocking(move || {
        use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, Signal, System};
        let Ok(mut sys) = System::new() else { return false };
        let p = Pid::from_u32(pid as u32);
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[p]), true, ProcessRefreshKind::nothing());
        if let Some(proc_) = sys.process(p)
            && proc_.kill_with(Signal::Term).is_none()
        {
            proc_.kill();
        }
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until && process_alive(pid) {
            std::thread::sleep(Duration::from_millis(125));
        }
        !process_alive(pid)
    })
    .await
}

fn tabs_file() -> PathBuf {
    paths::app_dir().join("tabs-cross.json")
}

/// The saved tab list (this app's own file; the Mac app keeps tabs.json)
#[tauri::command]
pub fn tabs_load() -> Value {
    std::fs::read(tabs_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}

#[tauri::command]
pub fn tabs_save(tabs: Value) -> Out<()> {
    let p = tabs_file();
    let _ = std::fs::create_dir_all(paths::app_dir());
    let tmp = p.with_extension("json.new");
    std::fs::write(&tmp, serde_json::to_vec(&tabs).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

// ───────────────────────── what runs in a tab ─────────────────────────

/// `ctxgraph pty _hold`, run from the data folder's copy of the CLI (the one the hooks run): a holder outlives the
/// app, and the app's own folder is replaced by an update (the Windows installer also ends the processes it finds
/// running from there) or is gone (an AppImage that quit). Without a CLI, this binary, which holds tabs just as well
/// (main() hands `pty …` to ctxgraph::pty).
fn holder_cmd() -> Vec<OsString> {
    let exe = crate::setup::hook_cli()
        .map(OsString::from)
        .or_else(|| std::env::current_exe().ok().map(OsString::from))
        .unwrap_or_else(|| "ctxgraph-app".into());
    vec![exe, "pty".into(), "_hold".into()]
}

fn existing_dir(cwd: &str) -> PathBuf {
    let p = PathBuf::from(cwd);
    if !cwd.is_empty() && p.is_dir() { p } else { paths::home() }
}

fn db_setting(con: &rusqlite::Connection, key: &str) -> ctxgraph::error::Res<Option<String>> {
    Ok(con.query_row("SELECT value FROM settings WHERE key=?", [key], |r| r.get::<_, Option<String>>(0)).ok().flatten())
}

/// The login shell tabs run in (the Mac app always uses zsh, like Terminal's default)
#[cfg(unix)]
fn login_shell() -> String {
    if cfg!(target_os = "macos") {
        return "/bin/zsh".into();
    }
    match paths::env_nonempty("SHELL") {
        Some(s) if std::path::Path::new(&s).exists() => s,
        _ => ["/bin/bash", "/bin/sh"].into_iter().find(|p| std::path::Path::new(p).exists()).unwrap_or("/bin/sh").into(),
    }
}

fn shell_argv() -> Vec<String> {
    #[cfg(unix)]
    {
        vec![login_shell(), "-l".into()]
    }
    #[cfg(windows)]
    {
        vec!["powershell.exe".into(), "-NoLogo".into()]
    }
}

/// Single quotes for sh, only when needed (Fmt.shellQuote)
#[cfg(unix)]
fn sh_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c)) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// Claude Code for this conversation, through a login shell on macOS and Linux so the user's PATH and
/// profile apply (same command line as the Mac app)
fn claude_argv(req: &OpenReq, spec: &Map<String, Value>, skip: bool) -> Vec<String> {
    let strings = |k: &str| -> Vec<String> {
        spec.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    let mut words = strings("wrap");
    words.push(procs::claude_bin().unwrap_or_else(|| "claude".into()));
    if skip {
        words.push("--dangerously-skip-permissions".into());
    }
    words.extend(strings("args"));
    words.push(if req.is_new { "--session-id" } else { "--resume" }.into());
    words.push(req.id.clone());
    #[cfg(unix)]
    {
        let line = words.iter().map(|w| sh_quote(w)).collect::<Vec<_>>().join(" ");
        vec![login_shell(), "-l".into(), "-i".into(), "-c".into(), format!("exec {line}")]
    }
    #[cfg(windows)]
    {
        let l = words[0].to_lowercase();
        if l.ends_with(".cmd") || l.ends_with(".bat") {
            let mut v: Vec<String> = vec!["cmd.exe".into(), "/d".into(), "/c".into()];
            v.extend(words);
            v
        } else {
            words
        }
    }
}

/// Environment for the program in a tab (TerminalManager.environment in the Mac app): the user's (in an AppImage,
/// without the image's launcher variables — procs::host_env), nothing from a Claude session the app itself may run in,
/// the model profile's variables, terminal identity, a full PATH.
fn tab_env(id: &str, extra: &Map<String, Value>) -> Vec<(String, String)> {
    let up = |k: &str| if cfg!(windows) { k.to_uppercase() } else { k.to_string() };
    let keep = |k: &str| {
        let k = up(k);
        !k.starts_with("CLAUDE")
            && (!k.starts_with("CTXGRAPH") || k == "CTXGRAPH_HOME")
            && k != "AI_AGENT"
            && !k.starts_with("ANTHROPIC_")
            && !k.starts_with("__CF")
            && !k.starts_with("XPC_")
            && k != "PATH"
    };
    let mut env: Vec<(String, String)> = procs::host_env()
        .into_iter()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, _)| keep(k))
        .collect();
    let mut set = |k: &str, v: String| {
        env.retain(|(x, _)| up(x) != up(k));
        env.push((k.to_string(), v));
    };
    for (k, v) in extra {
        if let Some(v) = v.as_str() {
            set(k, v.to_string());
        }
    }
    set("CTXGRAPH_TAB", id.to_string());
    set("TERM", "xterm-256color".into());
    set("COLORTERM", "truecolor".into());
    set("TERM_PROGRAM", "CtxGraph".into());
    let path = procs::extended_path(procs::host_var("PATH"));
    set("PATH", path.to_string_lossy().into_owned());
    #[cfg(unix)]
    {
        if std::env::var_os("LANG").is_none() {
            set("LANG", if ctxgraph::i18n::is_ko() { "ko_KR.UTF-8" } else { "en_US.UTF-8" }.into());
        }
        set("SHELL", login_shell());
        set("HOME", util::path_str(&paths::home()));
    }
    env
}

fn process_alive(pid: i64) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let Ok(mut sys) = System::new() else { return false };
    let p = Pid::from_u32(pid as u32);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[p]), true, ProcessRefreshKind::nothing());
    sys.process(p).is_some_and(|x| x.exists())
}
