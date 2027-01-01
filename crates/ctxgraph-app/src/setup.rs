//! First-run setup and the Claude Code settings tab (step 4a): hook status, turning the hooks on and off,
//! summary usage, and the agent switches. Mac app: Onboarding.swift (Onboarding, HookBanner, HookSettings).
//!
//! Hooks run the `ctxgraph` CLI that ships next to the app, never the app itself: Claude Code starts the hook
//! on every message, and both backends know their hooks by the name `ctxgraph … hook`. They run a copy of it in
//! the data folder (`bin/`), not the one in the app's folder: an AppImage runs from a mount that is gone once it
//! quits, macOS may start a downloaded app from a random path, and an update or uninstall replaces the app folder.

use crate::{App, Out};
use ctxgraph::{install, paths, util};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const EXE: &str = if cfg!(windows) { "ctxgraph.exe" } else { "ctxgraph" };

/// CTXGRAPH_CLI, else next to this program, else the workspace build (running from the repository)
pub fn cli_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("CTXGRAPH_CLI").filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let mut tries = vec![dir.join(EXE)];
    // crates/ctxgraph-app/target/<profile>/ → crates/ctxgraph/target/<profile>/
    if let (Some(profile), Some(crates)) = (dir.file_name(), dir.parent().and_then(Path::parent).and_then(Path::parent)) {
        tries.push(crates.join("ctxgraph").join("target").join(profile).join(EXE));
    }
    tries.into_iter().find(|p| p.is_file())
}

static HOOK_CLI: Mutex<Option<PathBuf>> = Mutex::new(None);

/// The CLI the hooks run: the data folder's copy of `cli_path()`, made or refreshed here (the shipped one when
/// copying fails). None when the app has no CLI to copy.
pub fn hook_cli() -> Option<PathBuf> {
    let mut held = HOOK_CLI.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = held.as_ref().filter(|p| p.is_file()) {
        return Some(p.clone());
    }
    let src = cli_path()?;
    let p = place_cli(&src, &paths::app_dir().join("bin")).unwrap_or_else(|e| {
        util::log(&format!("couldn't copy {} to the data folder: {e}", src.display()));
        src
    });
    *held = Some(p.clone());
    Some(p)
}

/// Copy `src` to `dir/ctxgraph[.exe]` unless it is already there byte for byte. The new file is written next to
/// the old one and renamed over it, so a hook starting meanwhile runs one whole program or the other; Windows
/// can't replace a running program, only rename it, so the old one moves aside first and goes on a later start.
pub fn place_cli(src: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let dst = dir.join(EXE);
    if same_bytes(src, &dst) {
        return Ok(dst);
    }
    std::fs::create_dir_all(dir)?;
    for e in std::fs::read_dir(dir)?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with(&format!("{EXE}.old-")) || name.starts_with(&format!("{EXE}.new-")) {
            let _ = std::fs::remove_file(e.path()); // still running (Windows): next time
        }
    }
    let tmp = dir.join(format!("{EXE}.new-{}", std::process::id()));
    std::fs::copy(src, &tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    }
    let old = dir.join(format!("{EXE}.old-{}", std::process::id()));
    let moved = cfg!(windows) && dst.exists() && std::fs::rename(&dst, &old).is_ok();
    if let Err(e) = std::fs::rename(&tmp, &dst) {
        if moved {
            let _ = std::fs::rename(&old, &dst);
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if moved {
        let _ = std::fs::remove_file(&old);
    }
    Ok(dst)
}

fn same_bytes(a: &Path, b: &Path) -> bool {
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) if x.len() == y.len() => matches!((std::fs::read(a), std::fs::read(b)), (Ok(p), Ok(q)) if p == q),
        _ => false,
    }
}

/// At start: hooks and the /ctx skill written from here point at the data folder's copy of the CLI
pub fn init() {
    if let Some(p) = hook_cli() {
        install::use_cli(&p);
    }
}

/// Commands of our hooks in settings.json (either backend: `ctxgraph hook`, `ctxgraph.py hook`)
fn hook_commands(settings: &Path) -> Vec<String> {
    let re = regex::Regex::new(r#"ctxgraph(?:\.py|\.exe)?['"]?\s+hook(?:\s|$)"#).expect("regex");
    let Ok(text) = std::fs::read_to_string(settings) else { return Vec::new() };
    let Ok(Value::Object(m)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let Some(Value::Object(hooks)) = m.get("hooks") else { return Vec::new() };
    let mut out = Vec::new();
    for groups in hooks.values().filter_map(Value::as_array) {
        for h in groups.iter().filter_map(|g| g.get("hooks")).filter_map(Value::as_array).flatten() {
            if let Some(c) = h.get("command").and_then(Value::as_str)
                && re.is_match(c)
                && !out.iter().any(|o| o == c)
            {
                out.push(c.to_string());
            }
        }
    }
    out
}

/// The script of a Mac app hook (`… ctxgraph.py hook`), quoted or not
fn mac_script(cmd: &str) -> Option<String> {
    let re = regex::Regex::new(r#"(?:'([^']*ctxgraph\.py)'|"([^"]*ctxgraph\.py)"|(\S*ctxgraph\.py))\s+hook"#).expect("regex");
    let c = re.captures(cmd)?;
    (1..=3).find_map(|i| c.get(i)).map(|m| m.as_str().to_string())
}

/// `ctxgraph hooks-status` plus what the app needs on top:
/// - `cli`: the CLI the hooks would run (null = not found, so the hooks can't be turned on)
/// - `owner`: "mac" when the Mac app's Python hooks are in and its script exists (they serve this app just as
///   well, so they count as on and are left alone), "this" for ours, "plugin" when there are none but CtxGraph's
///   Claude Code plugin is on (its hooks do the work, and stand aside while any of the app's are in), else null
/// - `mac_script`: the Mac app's script those hooks run
/// - `ok`: context flows (all hooks in, pointing at a program that exists)
fn status() -> Map<String, Value> {
    let path = install::claude_settings_path(&[]);
    let mut st = install::hooks_status(&path);
    let cli = hook_cli();
    let flag = |k: &str| st.get(k) == Some(&Value::Bool(true));
    let (installed, partial, stale, plugin) = (flag("installed"), flag("partial"), flag("stale"), flag("plugin"));
    let mac = hook_commands(&path).iter().find_map(|c| mac_script(c).filter(|p| Path::new(&util::expanduser(p)).is_file()));
    let mac_found = mac.is_some();
    let owner = match (installed || partial, mac_found) {
        (false, _) if plugin => json!("plugin"),
        (false, _) => Value::Null,
        (true, true) => json!("mac"),
        (true, false) => json!("this"),
    };
    let ours = installed && !partial && (mac_found || (!stale && cli.is_some()));
    st.insert("ok".into(), json!(ours || (plugin && !installed && !partial)));
    st.insert("mac_script".into(), json!(mac));
    st.insert("owner".into(), owner);
    st.insert("cli".into(), json!(cli.as_deref().map(util::path_str)));
    st
}

#[tauri::command]
pub async fn setup_status() -> Out<Map<String, Value>> {
    tauri::async_runtime::spawn_blocking(status).await.map_err(|e| e.to_string())
}

/// Turn the hooks on (and the /ctx skill) or off; returns the backend's one-line report
#[tauri::command]
pub async fn hooks_set(on: bool) -> Out<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = install::claude_settings_path(&[]);
        if !on {
            return Ok(install::uninstall_hooks(&path));
        }
        let Some(cli) = hook_cli() else {
            return Err(ctxgraph::tr!(
                format!("{EXE} 명령을 찾지 못했어요 — 앱과 같은 폴더에 있어야 해요"),
                format!("Couldn't find the {EXE} program — it belongs in the same folder as the app")
            ));
        };
        install::use_cli(&cli); // no-op when init already set it (it can't change while the app runs)
        Ok(install::install_hooks(&path, true))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Summaries made today, in 7 and 30 days, failures, by model (`ctxgraph usage`)
#[tauri::command]
pub async fn usage(app: tauri::State<'_, App>) -> Out<Map<String, Value>> {
    app.with(ctxgraph::summary::usage)
}

/// Settings the app may change from here (the agent switches); others come with the settings tabs
#[tauri::command]
pub async fn set_setting(app: tauri::State<'_, App>, key: String, value: String) -> Out<()> {
    if !crate::edit::SETTINGS.contains(&key.as_str()) {
        return Err(format!("setting {key} can't be changed here"));
    }
    if app.newer.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Err(ctxgraph::tr!(
            "이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요",
            "This data comes from a newer CtxGraph, so it isn't changed"
        )
        .to_string());
    }
    app.with(|con| {
        con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES(?1, ?2)", rusqlite::params![key, value])?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::{EXE, place_cli};

    #[test]
    fn cli_copy_is_made_kept_and_replaced() {
        let t = std::env::temp_dir().join(format!("ctxgraph-place-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        std::fs::create_dir_all(&t).unwrap();
        let src = t.join("shipped");
        std::fs::write(&src, b"v1").unwrap();
        let bin = t.join("data").join("bin");
        let dst = place_cli(&src, &bin).unwrap();
        assert_eq!(dst, bin.join(EXE));
        assert_eq!(std::fs::read(&dst).unwrap(), b"v1");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dst).unwrap().permissions().mode() & 0o777, 0o755);
        }
        let before = std::fs::metadata(&dst).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        place_cli(&src, &bin).unwrap(); // same bytes: left alone
        assert_eq!(std::fs::metadata(&dst).unwrap().modified().unwrap(), before);
        std::fs::write(&src, b"v2 longer").unwrap();
        std::fs::write(bin.join(format!("{EXE}.old-1")), b"leftover").unwrap();
        place_cli(&src, &bin).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"v2 longer");
        let names: Vec<String> = std::fs::read_dir(&bin).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into()).collect();
        assert_eq!(names, vec![EXE.to_string()], "no temporary or old copies left");
        std::fs::remove_dir_all(&t).unwrap();
    }

    use super::*;

    #[test]
    fn finds_the_mac_apps_script_in_any_quoting() {
        for (cmd, want) in [
            ("/usr/bin/python3 '/Applications/CtxGraph.app/Contents/Resources/ctxgraph.py' hook", "/Applications/CtxGraph.app/Contents/Resources/ctxgraph.py"),
            (r#"python3 "/Users/a b/ctx-graph/bin/ctxgraph.py" hook"#, "/Users/a b/ctx-graph/bin/ctxgraph.py"),
            ("/Users/a/ctx-graph/bin/ctxgraph.py hook", "/Users/a/ctx-graph/bin/ctxgraph.py"),
        ] {
            assert_eq!(mac_script(cmd).as_deref(), Some(want), "{cmd}");
        }
        assert_eq!(mac_script("/opt/ctxgraph/ctxgraph hook"), None);
    }
}
