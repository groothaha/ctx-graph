//! Child processes: the `claude` CLI, running sessions, tool shells, detached background jobs.

use crate::paths::{self, env_nonempty};
use crate::util::{self, is_executable, which};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The environment the user's own programs should get. Inside an AppImage, the launcher (AppRun and its GTK hook)
/// points PATH, LD_LIBRARY_PATH, PYTHONHOME, XDG_DATA_DIRS, GTK_*… into the image for the app's bundled libraries;
/// a shell, `claude` or a browser started with those loads the wrong libraries (a newer system's `env` fails on the
/// bundled libsystemd) or the wrong Python. So entries under $APPDIR leave every path list, variables pointing into
/// it go, and so do the launcher's own (APPDIR, APPIMAGE, ARGV0, OWD). Anywhere else: the environment as it is.
pub fn host_env() -> Vec<(OsString, OsString)> {
    host_env_from(std::env::vars_os().collect())
}

/// One variable of [`host_env`]
pub fn host_var(name: &str) -> Option<OsString> {
    host_env().into_iter().find(|(k, _)| is_key(k, name)).map(|(_, v)| v)
}

const APPIMAGE_LISTS: [&str; 12] = [
    "PATH", "LD_LIBRARY_PATH", "PYTHONPATH", "XDG_DATA_DIRS", "PERLLIB", "GSETTINGS_SCHEMA_DIR", "QT_PLUGIN_PATH",
    "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GI_TYPELIB_PATH", "GTK_PATH", "GIO_EXTRA_MODULES",
];

fn host_env_from(vars: Vec<(OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let get = |name: &str| vars.iter().find(|(k, _)| k == name).and_then(|(_, v)| v.to_str()).map(str::to_string);
    let (Some(dir), Some(_)) = (get("APPDIR"), get("APPIMAGE")) else { return vars };
    let dir = dir.trim_end_matches('/').to_string();
    if dir.is_empty() {
        return vars; // APPDIR=/ would match everything
    }
    let inside = |p: &str| p == dir || p.starts_with(&format!("{dir}/"));
    let mut out = Vec::with_capacity(vars.len());
    for (k, v) in vars {
        let (Some(ks), Some(vs)) = (k.to_str(), v.to_str()) else {
            out.push((k, v));
            continue;
        };
        if ["APPDIR", "APPIMAGE", "ARGV0", "OWD"].contains(&ks) {
            continue;
        }
        if APPIMAGE_LISTS.contains(&ks) {
            let kept: Vec<&str> = vs.split(':').filter(|e| !e.is_empty() && !inside(e)).collect();
            if !kept.is_empty() {
                out.push((k, kept.join(":").into()));
            }
            continue;
        }
        // the GTK hook's theme: Adwaita light/dark by the desktop's color scheme, not the user's choice
        if ks == "GTK_THEME" && (vs == "Adwaita:light" || vs == "Adwaita:dark") {
            continue;
        }
        if vs.split(':').any(inside) {
            continue;
        }
        out.push((k, v));
    }
    out
}

fn extra_dirs() -> Vec<PathBuf> {
    let mut v = vec![paths::home().join(".local").join("bin")];
    if cfg!(unix) {
        v.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    }
    if cfg!(windows) {
        if let Some(a) = env_nonempty("APPDATA") {
            v.push(PathBuf::from(a).join("npm"));
        }
    }
    v
}

/// PATH plus the folders Claude Code and Homebrew install to (an app started from the Dock has a short PATH)
pub fn extended_path(base: Option<OsString>) -> OsString {
    let mut dirs: Vec<PathBuf> = base.map(|b| std::env::split_paths(&b).collect()).unwrap_or_default();
    dirs.extend(extra_dirs());
    std::env::join_paths(dirs).unwrap_or_default()
}

pub fn claude_bin() -> Option<String> {
    if let Some(forced) = env_nonempty("CTXGRAPH_CLAUDE") {
        // test instances: a fake claude
        return is_executable(Path::new(&forced)).then_some(forced);
    }
    which("claude", &extended_path(host_var("PATH"))).map(|p| util::path_str(&p))
}

fn is_key(k: &OsString, name: &str) -> bool {
    let k = k.to_string_lossy();
    if cfg!(windows) { k.eq_ignore_ascii_case(name) } else { k == name }
}

/// Environment for our own `claude` calls: no CLAUDE* (not this conversation's session), and
/// CTXGRAPH_INTERNAL=1 so our hooks don't run again inside the summarizer
pub fn clean_env() -> Vec<(OsString, OsString)> {
    let mut path = None;
    let mut env: Vec<(OsString, OsString)> = Vec::new();
    for (k, v) in host_env() {
        let ks = k.to_string_lossy().to_string();
        if ks.starts_with("CLAUDE") || ks == "AI_AGENT" || is_key(&k, "CTXGRAPH_INTERNAL") {
            continue;
        }
        if is_key(&k, "PATH") {
            path = Some(v);
            continue;
        }
        env.push((k, v));
    }
    env.push(("CTXGRAPH_INTERNAL".into(), "1".into()));
    env.push(("PATH".into(), extended_path(path)));
    env
}

pub struct Out {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub enum RunErr {
    Io(std::io::Error),
    Timeout(Duration),
}

impl std::fmt::Display for RunErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunErr::Io(e) => write!(f, "{e}"),
            RunErr::Timeout(d) => write!(f, "timed out after {} seconds", d.as_secs()),
        }
    }
}

#[cfg(unix)]
fn exit_code(s: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    s.code().unwrap_or_else(|| -s.signal().unwrap_or(1))
}

#[cfg(not(unix))]
fn exit_code(s: std::process::ExitStatus) -> i32 {
    s.code().unwrap_or(-1)
}

/// `subprocess.run(argv, input=…, capture_output=True, text=True, timeout=…, env=clean_env())`
pub fn run(argv: &[String], input: Option<&str>, timeout: Duration, cwd: Option<&Path>) -> Result<Out, RunErr> {
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .env_clear()
        .envs(clean_env())
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(RunErr::Io)?;
    if let (Some(s), Some(mut si)) = (input, child.stdin.take()) {
        let s = s.to_string();
        std::thread::spawn(move || {
            let _ = si.write_all(s.as_bytes());
        });
    }
    let mut so = child.stdout.take();
    let mut se = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(s) = so.as_mut() {
            let _ = s.read_to_end(&mut v);
        }
        v
    });
    let t_err = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(s) = se.as_mut() {
            let _ = s.read_to_end(&mut v);
        }
        v
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RunErr::Timeout(timeout));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(RunErr::Io(e)),
        }
    };
    let stdout = String::from_utf8_lossy(&t_out.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&t_err.join().unwrap_or_default()).into_owned();
    Ok(Out { code: exit_code(status), stdout, stderr })
}

/// Claude Code sessions that are running now (`claude agents --json`), by session id
pub fn live_sessions() -> Map<String, Value> {
    let mut out = Map::new();
    let Some(claude) = claude_bin() else { return out };
    let Ok(r) = run(&[claude, "agents".into(), "--json".into()], None, Duration::from_secs(6), None) else {
        return out;
    };
    let text = if r.stdout.is_empty() { "[]" } else { r.stdout.as_str() };
    if let Ok(Value::Array(list)) = serde_json::from_str::<Value>(text) {
        for s in list {
            if util::truthy(s.get("sessionId")) {
                let sid = util::py_str(s.get("sessionId"));
                out.insert(sid, s);
            }
        }
    }
    out
}

/// Claude Code's Bash tool runs commands in a shell that sources this snapshot
const TOOL_SHELL_MARKS: [&str; 2] = ["shell-snapshots/snapshot-", "shell-snapshots\\snapshot-"];

/// For each pid, how many Claude tool commands (Bash, background jobs) still run under it
pub fn tool_shells(pids: &[i64]) -> HashMap<i64, i64> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let Ok(mut sys) = System::new() else {
        return pids.iter().map(|p| (*p, 1)).collect(); // unknown → treat as running (don't sleep)
    };
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always));
    let mut kids: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut cmd: HashMap<i64, String> = HashMap::new();
    for (pid, p) in sys.processes() {
        let pid = pid.as_u32() as i64;
        if let Some(pp) = p.parent() {
            kids.entry(pp.as_u32() as i64).or_default().push(pid);
        }
        let line = p.cmd().iter().map(|s| s.to_string_lossy()).collect::<Vec<_>>().join(" ");
        cmd.insert(pid, line);
    }
    let mut res = HashMap::new();
    for &root in pids {
        let mut n = 0;
        let mut stack: Vec<i64> = kids.get(&root).cloned().unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        while let Some(p) = stack.pop() {
            if !seen.insert(p) {
                continue;
            }
            if cmd.get(&p).is_some_and(|c| TOOL_SHELL_MARKS.iter().any(|m| c.contains(m))) {
                n += 1;
            }
            stack.extend(kids.get(&p).cloned().unwrap_or_default());
        }
        res.insert(root, n);
    }
    res
}

/// Start `<this binary> args…` in the background, detached from the hook, output to the log
pub fn spawn_self(args: &[&str]) {
    let Ok(exe) = std::env::current_exe() else { return };
    let _ = std::fs::create_dir_all(paths::app_dir());
    let log = std::fs::OpenOptions::new().create(true).append(true).open(paths::log_path());
    let mut cmd = Command::new(exe);
    cmd.args(args).env_clear().envs(host_env()).stdin(Stdio::null());
    match log {
        Ok(f) => {
            let f2 = f.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null());
            cmd.stdout(f).stderr(f2);
        }
        Err(_) => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let _ = cmd.spawn();
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB);
        if cmd.spawn().is_err() {
            cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
            let _ = cmd.spawn();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    #[test]
    fn appimage_launcher_variables_stay_out_of_child_programs() {
        let m = "/tmp/.mount_CtxGrabC12";
        // what AppRun (AppImageKit) and linuxdeploy-plugin-gtk.sh export, with the user's values appended
        let got = host_env_from(env(&[
            ("APPDIR", m),
            ("APPIMAGE", "/home/u/Apps/CtxGraph_0.2.0_amd64.AppImage"),
            ("ARGV0", "./CtxGraph_0.2.0_amd64.AppImage"),
            ("OWD", "/home/u"),
            ("PATH", &format!("{m}/usr/bin/:{m}/usr/sbin/:{m}/usr/games/:{m}/bin/:{m}/sbin/:/home/u/.local/bin:/usr/bin:/bin")),
            ("LD_LIBRARY_PATH", &format!("{m}/usr/lib/:{m}/usr/lib/x86_64-linux-gnu/:{m}/lib/:")),
            ("PYTHONHOME", &format!("{m}/usr/")),
            ("PYTHONPATH", &format!("{m}/usr/share/pyshared/:/home/u/py")),
            ("XDG_DATA_DIRS", &format!("{m}/usr/share/:{m}/usr/share:/usr/share:/usr/local/share")),
            ("GTK_PATH", &format!("{m}//usr/lib/gtk-3.0")),
            ("GDK_PIXBUF_MODULE_FILE", &format!("{m}//usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache")),
            ("GTK_DATA_PREFIX", m),
            ("GTK_THEME", "Adwaita:dark"),
            ("HOME", "/home/u"),
            ("APPIMAGE_EXTRACT_AND_RUN", "1"),
            ("NOT_OURS", "/tmp/.mount_CtxGrabC12345/x"),
        ]));
        let want = env(&[
            ("PATH", "/home/u/.local/bin:/usr/bin:/bin"),
            ("PYTHONPATH", "/home/u/py"),
            ("XDG_DATA_DIRS", "/usr/share:/usr/local/share"),
            ("HOME", "/home/u"),
            ("APPIMAGE_EXTRACT_AND_RUN", "1"),
            ("NOT_OURS", "/tmp/.mount_CtxGrabC12345/x"),
        ]);
        assert_eq!(got, want);
    }

    #[test]
    fn outside_an_appimage_the_environment_is_unchanged() {
        let e = env(&[("PATH", "/usr/bin:/bin"), ("LD_LIBRARY_PATH", "/opt/x/lib"), ("GTK_THEME", "Adwaita:dark")]);
        assert_eq!(host_env_from(e.clone()), e);
        // APPDIR alone (someone's own variable) isn't an AppImage
        let e = env(&[("APPDIR", "/srv/app"), ("PATH", "/srv/app/bin:/usr/bin")]);
        assert_eq!(host_env_from(e.clone()), e);
    }
}
