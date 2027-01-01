//! Settings commands that aren't plain database writes (step 4c): API keys, testing a model profile,
//! importing orc aliases, picking folders, showing a folder, and the bundled terminal font.
//! The writes themselves go through `edit` (settings, profiles, folders).

use crate::{App, Out};
use ctxgraph::db::RowExt;
use ctxgraph::{settings, tr};
use serde_json::{Value, json};

fn newer(app: &App) -> Out<()> {
    if app.newer.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Err(tr!("이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요", "This data comes from a newer CtxGraph, so it isn't changed"));
    }
    Ok(())
}

/// Save or clear an API key in keys.json (0600). Returns the notice the Mac app shows.
#[tauri::command]
pub async fn set_key(app: tauri::State<'_, App>, name: String, value: String) -> Out<String> {
    newer(&app)?;
    Ok(match settings::set_key(&name, &value) {
        Ok(true) => tr!("키를 저장했어요", "Key saved"),
        Ok(false) => tr!("키를 지웠어요", "Key removed"),
        Err(_) => tr!("키를 저장하지 못했어요", "Couldn't save the key"),
    })
}

/// `ctxgraph test-model <id>`: one short request with that profile. Returns "OK (1.2s): …" or "Failed: …".
#[tauri::command]
pub async fn test_model(id: String) -> Out<String> {
    tauri::async_runtime::spawn_blocking(move || -> Out<String> {
        let con = ctxgraph::db::open().map_err(|e| e.to_string())?;
        let m = ctxgraph::models::model_row(&con, Some(&id)).map_err(|e| e.to_string())?;
        if m.s("provider").as_deref() == Some("subscription") {
            return Ok(tr!("구독 모델은 Claude Code 로그인으로 동작 (시험 생략)", "subscription models use the Claude Code login (test skipped)"));
        }
        let t0 = ctxgraph::util::now();
        Ok(match ctxgraph::models::http_messages(&con, &m, "Reply briefly.", "Reply with exactly one word: pong", 1500, 90) {
            Ok(out) => format!("OK ({:.1}s): {}", ctxgraph::util::now() - t0, ctxgraph::util::one_line(&out, 80)),
            Err(e) => format!("{}: {e}", tr!("실패", "Failed")),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `ctxgraph import-orc [--key]`: OR_MODELS aliases from ~/.config/openrouter/or.zsh as profiles, and with
/// `key` the OpenRouter key file too. Returns the one-line result.
#[tauri::command]
pub async fn import_orc(app: tauri::State<'_, App>, key: bool) -> Out<String> {
    newer(&app)?;
    let n = app.with(ctxgraph::models::import_orc)?;
    let mut msg = tr!(format!("orc 별칭 {n}개 가져옴"), format!("imported {n} orc aliases"));
    if key {
        let kp = ctxgraph::paths::orc_key_path();
        match std::fs::read_to_string(&kp) {
            Ok(k) => {
                settings::set_key("openrouter", ctxgraph::util::strip(&k)).map_err(|e| e.to_string())?;
                msg += &tr!(" · OpenRouter 키 복사함", " · copied the OpenRouter key");
            }
            Err(_) => msg += &format!("{} ({})", tr!(" · 키 파일 없음", " · no key file"), ctxgraph::util::path_str(&kp)),
        }
    }
    Ok(msg)
}

/// What the settings window needs besides the snapshot: which keys are saved, where keys.json is, and
/// whether orc's files are there to import
#[tauri::command]
pub async fn prefs_info() -> Out<Value> {
    Ok(json!({
        "keys": settings::key_status(),
        "keys_file": settings::keys_file(),
        "orc_aliases": ctxgraph::paths::orc_path().is_file(),
        "orc_key": ctxgraph::paths::orc_key_path().is_file(),
    }))
}

/// The native folder picker (several at once). Empty when cancelled.
#[tauri::command]
pub async fn pick_folders(window: tauri::Window, title: Option<String>, start: Option<String>) -> Out<Vec<String>> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = window.dialog().file().set_parent(&window);
    if let Some(t) = title.filter(|t| !t.is_empty()) {
        d = d.set_title(t);
    }
    if let Some(s) = start.filter(|s| std::path::Path::new(s).is_dir()) {
        d = d.set_directory(s);
    }
    Ok(d.blocking_pick_folders()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .map(|p| ctxgraph::util::path_str(&p))
        .collect())
}

/// Show a folder or file in the file manager (Finder and Explorer select it in its folder; elsewhere the
/// folder opens, since xdg-open on a file would open the file itself)
#[tauri::command]
pub async fn reveal(path: String) -> Out<()> {
    let mut c = if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg("-R").arg(&path);
        c
    } else if cfg!(windows) {
        let mut c = std::process::Command::new("explorer");
        c.arg(format!("/select,{path}"));
        c
    } else {
        let p = std::path::Path::new(&path);
        let mut c = std::process::Command::new("xdg-open");
        c.arg(if p.is_file() { p.parent().unwrap_or(p) } else { p });
        c
    };
    // the file manager is the user's program: not with an AppImage's libraries (procs::host_env)
    c.env_clear().envs(ctxgraph::procs::host_env());
    c.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// D2Coding, the terminal font whose Hangul is exactly two Latin letters wide (the Mac app bundles the same
/// files). The page loads it with the FontFace API only when the terminal uses it.
#[tauri::command]
pub fn term_font_data(bold: bool) -> tauri::ipc::Response {
    static REGULAR: &[u8] = include_bytes!("../../../app/Fonts/D2Coding.ttf");
    static BOLD: &[u8] = include_bytes!("../../../app/Fonts/D2CodingBold.ttf");
    tauri::ipc::Response::new(if bold { BOLD } else { REGULAR }.to_vec())
}
