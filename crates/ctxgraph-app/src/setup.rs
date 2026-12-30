//! First-run setup and the Claude Code settings tab (step 4a): hook status, turning the hooks on and off,
//! summary usage, and the agent switches. Mac app: Onboarding.swift (Onboarding, HookBanner, HookSettings).
//!
//! Hooks run the `ctxgraph` CLI that ships next to the app, never the app itself: Claude Code starts the hook
//! on every message, and both backends know their hooks by the name `ctxgraph … hook`.

use crate::{App, Out};
use ctxgraph::{install, util};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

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

/// At start: hooks and the /ctx skill written from here point at the CLI
pub fn init() {
    if let Some(p) = cli_path() {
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
///   well, so they count as on and are left alone), "this" for ours, null when there are none
/// - `mac_script`: the Mac app's script those hooks run
/// - `ok`: context flows (all hooks in, pointing at a program that exists)
fn status() -> Map<String, Value> {
    let path = install::claude_settings_path(&[]);
    let mut st = install::hooks_status(&path);
    let cli = cli_path();
    let flag = |k: &str| st.get(k) == Some(&Value::Bool(true));
    let (installed, partial, stale) = (flag("installed"), flag("partial"), flag("stale"));
    let mac = hook_commands(&path).iter().find_map(|c| mac_script(c).filter(|p| Path::new(&util::expanduser(p)).is_file()));
    let mac_found = mac.is_some();
    let owner = match (installed || partial, mac_found) {
        (false, _) => Value::Null,
        (true, true) => json!("mac"),
        (true, false) => json!("this"),
    };
    st.insert("ok".into(), json!(installed && !partial && (mac_found || (!stale && cli.is_some()))));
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
        if cli_path().is_none() {
            return Err(ctxgraph::tr!(
                format!("{EXE} 명령을 찾지 못했어요 — 앱과 같은 폴더에 있어야 해요"),
                format!("Couldn't find the {EXE} program — it belongs in the same folder as the app")
            ));
        }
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
    if !matches!(key.as_str(), "show_agents" | "agents_webfetch") {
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
