//! Where things live. Same layout as bin/ctxgraph.py on macOS; the per-OS data folder is new.

use std::path::PathBuf;

pub fn env_nonempty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// Claude Code transcripts (always under ~/.claude, like the Python version)
pub fn projects() -> PathBuf {
    home().join(".claude").join("projects")
}

/// Claude Code settings and skills (CLAUDE_CONFIG_DIR wins)
pub fn claude_dir() -> PathBuf {
    match env_nonempty("CLAUDE_CONFIG_DIR") {
        Some(d) => PathBuf::from(d),
        None => home().join(".claude"),
    }
}

/// CTXGRAPH_HOME: another data folder for test instances (hooks always use the default)
pub fn app_dir() -> PathBuf {
    if let Some(d) = env_nonempty("CTXGRAPH_HOME") {
        return PathBuf::from(d);
    }
    default_app_dir()
}

#[cfg(target_os = "macos")]
fn default_app_dir() -> PathBuf {
    home().join("Library").join("Application Support").join("CtxGraph")
}

#[cfg(windows)]
fn default_app_dir() -> PathBuf {
    match env_nonempty("APPDATA") {
        Some(a) => PathBuf::from(a).join("CtxGraph"),
        None => home().join("AppData").join("Roaming").join("CtxGraph"),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn default_app_dir() -> PathBuf {
    match env_nonempty("XDG_DATA_HOME") {
        Some(d) => PathBuf::from(d).join("ctxgraph"),
        None => home().join(".local").join("share").join("ctxgraph"),
    }
}

pub fn db_path() -> PathBuf {
    app_dir().join("graph.sqlite")
}

pub fn work_dir() -> PathBuf {
    app_dir().join("work")
}

pub fn lock_dir() -> PathBuf {
    app_dir().join("locks")
}

pub fn log_path() -> PathBuf {
    app_dir().join("ctxgraph.log")
}

pub fn keys_path() -> PathBuf {
    app_dir().join("keys.json")
}

pub fn orc_path() -> PathBuf {
    home().join(".config").join("openrouter").join("or.zsh")
}

pub fn orc_key_path() -> PathBuf {
    home().join(".config").join("openrouter").join("key")
}
