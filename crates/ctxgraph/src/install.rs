//! Installing the Claude Code hooks and the /ctx skill. Only our entries are touched; the rest of the user's
//! settings.json stays byte-for-byte the same in meaning (a backup is kept next to it).

use crate::paths::claude_dir;
use crate::procs::{self, claude_bin};
use crate::pyjson;
use crate::util::{self, expanduser, fmt_local, shell_quote};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

const HOOK_EVENTS: [(&str, Option<&str>); 5] = [
    ("UserPromptSubmit", None),
    ("SessionStart", None),
    ("Stop", None),
    ("Notification", None),
    ("PreToolUse", Some("Edit|Write|MultiEdit|NotebookEdit")),
];
const SKILL_MARK: &str = "<!-- ctxgraph:managed -->";
const SKILL_KO: &str = include_str!("../../../bin/ctx-skill.md");
const SKILL_EN: &str = include_str!("../../../bin/ctx-skill.en.md");

pub fn claude_settings_path(args: &[String]) -> PathBuf {
    if let Some(i) = args.iter().position(|a| a == "--settings") {
        if i + 1 < args.len() {
            return expanduser(&args[i + 1]);
        }
    }
    claude_dir().join("settings.json")
}

static CLI: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// The app installs hooks for the `ctxgraph` program next to it, not for itself (Claude Code runs the hook
/// on every message, and both backends know their hooks by the name `ctxgraph … hook`)
pub fn use_cli(path: &Path) {
    let _ = CLI.set(util::path_str(path));
}

/// How Claude Code should run this program (quoted when the path has spaces)
fn cli() -> String {
    let exe = CLI
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::current_exe().map(|p| util::path_str(&p)).unwrap_or_else(|_| "ctxgraph".into()));
    shell_quote(&exe)
}

pub fn hook_command() -> String {
    format!("{} hook", cli())
}

/// Our hook command: …/ctxgraph hook, …/ctxgraph.py hook (the Python version), quoted or not
fn our_hook(h: &Value) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r#"ctxgraph(?:\.py|\.exe)?['"]?\s+hook(?:\s|$)"#).expect("regex"));
    let Some(o) = h.as_object() else { return false };
    let cmd = match o.get("command") {
        None => String::new(),
        Some(v) => util::py_str(Some(v)),
    };
    re.is_match(&cmd)
}

fn read_settings(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let text = if text.is_empty() { "{}" } else { text.as_str() };
    match serde_json::from_str::<Value>(text).map_err(|e| e.to_string())? {
        Value::Object(m) => Ok(m),
        _ => Err(tr!("settings.json 이 객체가 아님", "settings.json is not an object")),
    }
}

/// Write atomically after keeping a backup. Returns the backup path.
fn write_settings(path: &Path, data: &Map<String, Value>) -> std::io::Result<Option<String>> {
    let mut backup = None;
    if path.exists() {
        let stamp = fmt_local(util::now(), "%Y%m%d-%H%M%S");
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut b = path.with_file_name(format!("{name}.bak-ctxgraph-{stamp}"));
        let mut k = 2;
        while b.exists() {
            b = path.with_file_name(format!("{name}.bak-ctxgraph-{stamp}-{k}"));
            k += 1;
        }
        std::fs::copy(path, &b)?;
        backup = Some(util::path_str(&b));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let tmp = path.with_file_name(format!("{name}.ctxgraph-tmp"));
    std::fs::write(&tmp, pyjson::dumps_indent(&Value::Object(data.clone()), 2) + "\n")?;
    std::fs::rename(&tmp, path)?;
    Ok(backup)
}

fn skill_path() -> PathBuf {
    claude_dir().join("skills").join("ctx").join("SKILL.md")
}

fn skill_state() -> &'static str {
    let p = skill_path();
    if !p.exists() {
        return "none";
    }
    match std::fs::read_to_string(&p) {
        Ok(t) if t.contains(SKILL_MARK) => "managed",
        _ => "custom",
    }
}

fn skill_text() -> String {
    let tpl = if crate::i18n::is_ko() { SKILL_KO } else { SKILL_EN };
    tpl.replace("{{CLI}}", &cli()).replace("{{MARK}}", SKILL_MARK)
}

pub fn hooks_status(path: &Path) -> Map<String, Value> {
    let claude = claude_bin();
    let version = claude.as_ref().and_then(|c| {
        procs::run(&[c.clone(), "--version".into()], None, Duration::from_secs(5), None)
            .ok()
            .and_then(|r| r.stdout.split_whitespace().next().map(String::from))
    });
    let command = hook_command();
    let mut out = Map::new();
    out.insert("settings".into(), json!(util::path_str(path)));
    out.insert("command".into(), json!(command));
    out.insert("claude".into(), json!(claude));
    out.insert("claude_version".into(), json!(version));
    out.insert("skill".into(), json!(skill_state()));
    out.insert("installed".into(), json!(false));
    out.insert("partial".into(), json!(false));
    out.insert("stale".into(), json!(false));
    out.insert("error".into(), Value::Null);
    let settings = match read_settings(path) {
        Ok(s) => s,
        Err(e) => {
            out.insert("error".into(), json!(format!("{}: {e}", tr!("settings.json 을 읽을 수 없어요", "Can't read settings.json"))));
            return out;
        }
    };
    let hooks = match settings.get("hooks") {
        Some(Value::Object(h)) => h.clone(),
        _ => Map::new(),
    };
    let mut have = Vec::new();
    let mut stale = false;
    for (ev, _) in HOOK_EVENTS {
        let groups = hooks.get(ev).and_then(Value::as_array).cloned().unwrap_or_default();
        let found: Vec<Value> = groups
            .iter()
            .filter(|g| g.is_object())
            .flat_map(|g| g.get("hooks").and_then(Value::as_array).cloned().unwrap_or_default())
            .filter(our_hook)
            .collect();
        have.push(!found.is_empty());
        if found.iter().any(|h| {
            let c = h.get("command").and_then(Value::as_str).unwrap_or("");
            c != command && !other_cli_hook(c)
        }) {
            stale = true;
        }
    }
    out.insert("stale".into(), json!(stale));
    out.insert("plugin".into(), json!(plugin_enabled(&settings)));
    out.insert("installed".into(), json!(have.iter().all(|h| *h)));
    out.insert("partial".into(), json!(have.iter().any(|h| *h) && !have.iter().all(|h| *h)));
    out
}

/// CtxGraph's Claude Code plugin (plugin/ in the repository) is on in these settings: it brings its own hooks and
/// /ctx skill, and its hooks stand aside while the app's are in settings.json, so context flows either way
fn plugin_enabled(settings: &Map<String, Value>) -> bool {
    settings
        .get("enabledPlugins")
        .and_then(Value::as_object)
        .is_some_and(|m| m.iter().any(|(k, v)| k.starts_with("ctxgraph@") && v.as_bool() == Some(true)))
}

/// A hook for another copy of the `ctxgraph` program that is still there (the other-OS app, or this CLI
/// somewhere else): it reads the same data, so context flows and there is nothing to fix. Same rule as
/// `_rust_hook` in ctxgraph.py.
fn other_cli_hook(cmd: &str) -> bool {
    let Some(argv) = util::shell_split(cmd) else { return false };
    if argv.len() != 2 || argv[1] != "hook" {
        return false;
    }
    let p = Path::new(&argv[0]);
    matches!(p.file_name().and_then(|n| n.to_str()), Some("ctxgraph" | "ctxgraph.exe")) && p.is_file() && util::is_executable(p)
}

fn read_failed(e: &str) -> String {
    tr!(
        format!("실패: settings.json 을 읽을 수 없어요 ({e}) — 고치지 않았어요"),
        format!("Failed: can't read settings.json ({e}) — nothing was changed")
    )
}

fn backup_note(backup: Option<String>) -> String {
    match backup {
        Some(b) => tr!(format!(" (백업: {b})"), format!(" (backup: {b})")),
        None => String::new(),
    }
}

pub fn install_hooks(path: &Path, skill: bool) -> String {
    let mut data = match read_settings(path) {
        Ok(d) => d,
        Err(e) => return read_failed(&e),
    };
    let before = data.clone();
    let cmd = hook_command();
    let hooks = data.entry("hooks").or_insert_with(|| json!({}));
    let Some(hooks) = hooks.as_object_mut() else { return read_failed("hooks") };
    for (ev, matcher) in HOOK_EVENTS {
        let groups = hooks.entry(ev).or_insert_with(|| json!([]));
        let Some(groups) = groups.as_array_mut() else { return read_failed(ev) };
        let mut found = false;
        for g in groups.iter_mut() {
            if let Some(hs) = g.get_mut("hooks").and_then(Value::as_array_mut) {
                for h in hs.iter_mut() {
                    if our_hook(h) {
                        h["command"] = json!(cmd); // the app moved → fix the path
                        found = true;
                    }
                }
            }
        }
        if !found {
            let mut g = Map::new();
            if let Some(m) = matcher {
                g.insert("matcher".into(), json!(m));
            }
            g.insert("hooks".into(), json!([{"type": "command", "command": cmd, "timeout": 5}]));
            groups.push(Value::Object(g));
        }
    }
    let mut msgs = Vec::new();
    if data != before {
        match write_settings(path, &data) {
            Ok(b) => msgs.push(tr!("훅을 넣었어요", "Hooks installed") + &backup_note(b)),
            Err(e) => return read_failed(&e.to_string()),
        }
    } else {
        msgs.push(tr!("훅은 이미 들어 있어요", "Hooks are already installed"));
    }
    let plugin = read_settings(path).map(|s| plugin_enabled(&s)).unwrap_or(false);
    if skill && plugin {
        // the plugin's /ctx does the same; two would both show up in Claude Code
        if skill_state() == "managed" && std::fs::remove_file(skill_path()).is_ok() {
            msgs.push(tr!("/ctx 는 플러그인 것을 써요 (앱의 /ctx 스킬은 뺐어요)", "/ctx comes from the plugin (removed the app's /ctx skill)"));
        }
    } else if skill {
        if skill_state() == "custom" {
            msgs.push(tr!("/ctx 스킬은 직접 만든 것이 있어 그대로 둠", "kept your own /ctx skill"));
        } else {
            let sp = skill_path();
            let ok = sp.parent().map(std::fs::create_dir_all).transpose().is_ok() && std::fs::write(&sp, skill_text()).is_ok();
            if ok {
                msgs.push(tr!("/ctx 스킬을 넣었어요", "/ctx skill installed"));
            }
        }
    }
    msgs.join(" · ")
}

pub fn uninstall_hooks(path: &Path) -> String {
    let mut data = match read_settings(path) {
        Ok(d) => d,
        Err(e) => return read_failed(&e),
    };
    let mut removed = 0usize;
    let mut now_empty = false;
    if let Some(Value::Object(hooks)) = data.get_mut("hooks") {
        let events: Vec<String> = hooks.keys().cloned().collect();
        for ev in events {
            let Some(Value::Array(groups)) = hooks.get_mut(&ev) else { continue };
            let mut kept = Vec::new();
            for mut g in std::mem::take(groups) {
                if let Some(hs) = g.get_mut("hooks").and_then(Value::as_array_mut) {
                    let n = hs.len();
                    hs.retain(|h| !our_hook(h));
                    removed += n - hs.len();
                    if hs.is_empty() {
                        continue;
                    }
                }
                kept.push(g);
            }
            if kept.is_empty() {
                hooks.shift_remove(&ev);
            } else {
                hooks.insert(ev, Value::Array(kept));
            }
        }
        now_empty = hooks.is_empty();
    }
    let mut msgs = Vec::new();
    if removed > 0 {
        if now_empty {
            data.shift_remove("hooks");
        }
        match write_settings(path, &data) {
            Ok(b) => msgs.push(tr!(format!("훅 {removed}개를 뺐어요"), format!("Removed {removed} hooks")) + &backup_note(b)),
            Err(e) => return read_failed(&e.to_string()),
        }
    } else {
        msgs.push(tr!("뺄 훅이 없어요", "No hooks to remove"));
    }
    if skill_state() == "managed" && std::fs::remove_file(skill_path()).is_ok() {
        msgs.push(tr!("/ctx 스킬을 지웠어요", "/ctx skill removed"));
    }
    msgs.join(" · ")
}
