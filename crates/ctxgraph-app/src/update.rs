//! Updates (step 5c). Copies installed with an installer (setup .exe, .deb, AppImage) look for a newer version in
//! latest.json of the newest GitHub release (tauri.conf.json plugins.updater). The download is checked against the
//! project's signing key before anything is installed. Off on macOS, where the download is the Swift app, and in
//! copies not made by the installer build (cargo build, the repository).
//!
//! Windows: the installer runs in its passive mode and starts the new version itself. Linux: the .deb goes in through
//! pkexec (else sudo), the AppImage file is replaced, and the app restarts (an AppImage in the user's environment, see
//! restart). Terminal tabs survive either way: their
//! holders run the data folder's copy of the ctxgraph CLI, which no installer touches (see term.rs).

use crate::Out;
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::Emitter;
use tauri_plugin_updater::{Update, UpdaterExt};

/// The update the last check found, kept for update_install
#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

pub fn can_update() -> bool {
    !cfg!(target_os = "macos") && tauri::utils::platform::bundle_type().is_some()
}

/// Look for a newer version: {version, current, notes}, or null when there is none (or this copy can't update)
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle, pending: tauri::State<'_, Pending>) -> Out<Value> {
    if !can_update() {
        return Ok(Value::Null);
    }
    let found = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let out = found.as_ref().map(|u| json!({ "version": u.version, "current": u.current_version, "notes": u.body }));
    *pending.0.lock().unwrap_or_else(|e| e.into_inner()) = found;
    Ok(out.unwrap_or(Value::Null))
}

/// Download the update the last check found, check its signature, install it and start the new version.
/// The page hears `update-progress` ({done, total} bytes) about once per percent.
#[tauri::command]
pub async fn update_install(app: tauri::AppHandle, pending: tauri::State<'_, Pending>) -> Out<()> {
    let update = pending.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    let Some(update) = update else {
        return Err(ctxgraph::tr!("설치할 업데이트가 없어요 — 다시 확인해 주세요", "There's no update to install — check again"));
    };
    let (events, mut done, mut shown) = (app.clone(), 0usize, u64::MAX);
    let progress = move |chunk: usize, total: Option<u64>| {
        done += chunk;
        let pct = total.filter(|t| *t > 0).map(|t| done as u64 * 100 / t).unwrap_or(0);
        if pct != shown {
            shown = pct;
            let _ = events.emit("update-progress", json!({ "done": done, "total": total }));
        }
    };
    update.download_and_install(progress, || {}).await.map_err(|e| e.to_string())?;
    restart(&app)
}

/// Start the new version and quit. An AppImage is started in the user's environment (procs::host_env), not this
/// process's: that one has the old image's launcher variables (LD_LIBRARY_PATH into its folder …), and the new
/// image's launcher script would run the system's bash through `env` with the old image's libraries — which fails
/// where the system's libraries are newer. Tauri's own restart passes the environment on as it is.
fn restart(app: &tauri::AppHandle) -> Out<()> {
    if let Some(image) = std::env::var_os("APPIMAGE") {
        let started = std::process::Command::new(&image)
            .args(std::env::args_os().skip(1))
            .env_clear()
            .envs(ctxgraph::procs::host_env())
            .spawn();
        match started {
            Ok(_) => {
                app.exit(0);
                return Ok(());
            }
            Err(e) => ctxgraph::util::log(&format!("update: starting {} failed: {e}", image.to_string_lossy())),
        }
    }
    app.restart()
}
