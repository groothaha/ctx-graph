//! Terminal holders on every OS: a holder keeps its program running when the app goes away, and the
//! next app that attaches gets the screen back (step 3's gate). The program inside is `ctxgraph pty _echo`.

use ctxgraph::pty::{self, Client, Launch};
use regex::Regex;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_ctxgraph");

/// Escape sequences out, so "got:hello" can be found in what ConPTY or a shell drew
static ESC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b(\[[0-9;?<>=]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[@-_])").unwrap());

struct Dir(PathBuf);

impl Dir {
    fn new(tag: &str) -> Dir {
        // short: Unix socket paths have to fit in about 104 bytes
        let d = std::env::temp_dir().join(format!("cgp{}{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// One app terminal: a connection plus everything it received
struct Term {
    c: Arc<Client>,
    rx: mpsc::Receiver<(u8, Vec<u8>)>,
    raw: Vec<u8>,
    exit: Option<i32>,
    detached: bool,
    closed: bool,
}

impl Term {
    fn open(sock: &Path, launch: Option<&Launch>) -> (Term, bool) {
        let (c, fresh) = pty::open(sock, launch).unwrap_or_else(|e| panic!("open {}: {e:?}", sock.display()));
        let c = Arc::new(c);
        let (tx, rx) = mpsc::channel();
        let r = c.clone();
        thread::spawn(move || {
            for f in r.frames() {
                if tx.send(f).is_err() {
                    return;
                }
            }
            let _ = tx.send((0, Vec::new())); // closed
        });
        c.attach(24, 80).unwrap();
        (Term { c, rx, raw: Vec::new(), exit: None, detached: false, closed: false }, fresh)
    }

    fn text(&self) -> String {
        ESC.replace_all(&String::from_utf8_lossy(&self.raw), "").into_owned()
    }

    fn take(&mut self, (k, p): (u8, Vec<u8>)) {
        match k {
            b'R' | b'O' => self.raw.extend(p),
            b'X' => self.exit = Some(i32::from_be_bytes([p[0], p[1], p[2], p[3]])),
            b'D' => self.detached = true,
            0 => self.closed = true,
            _ => {}
        }
    }

    /// Wait until `done` holds (at most `secs`)
    fn wait(&mut self, secs: u64, done: impl Fn(&Term) -> bool) -> bool {
        let until = Instant::now() + Duration::from_secs(secs);
        while !done(self) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() || self.closed {
                return done(self);
            }
            if let Ok(f) = self.rx.recv_timeout(left.min(Duration::from_millis(100))) {
                self.take(f);
            }
        }
        true
    }

    fn see(&mut self, s: &str) {
        let ok = self.wait(30, |t| t.text().contains(s));
        assert!(ok, "never saw {s:?} in:\n{}", self.text());
    }

    fn line(&self, s: &str) {
        self.c.input(format!("{s}\r").as_bytes()).unwrap();
    }
}

fn echo_launch<'a>(holder: &'a [OsString], argv: &'a [String], dir: &'a Path, meta: &'a str) -> Launch<'a> {
    Launch { holder, meta, argv, cwd: Some(dir), env: None, rows: 24, cols: 80 }
}

fn holder() -> Vec<OsString> {
    vec![BIN.into(), "pty".into(), "_hold".into()]
}

fn echo() -> Vec<String> {
    vec![BIN.into(), "pty".into(), "_echo".into()]
}

fn wait_gone(sock: &Path) {
    let until = Instant::now() + Duration::from_secs(10);
    while (pty::probe(sock).is_some() || sock.exists()) && Instant::now() < until {
        thread::sleep(Duration::from_millis(100));
    }
    assert!(pty::probe(sock).is_none(), "holder still answers");
    assert!(!sock.exists(), "socket file left behind");
}

#[test]
fn holder_keeps_running_and_the_next_app_gets_the_screen_back() {
    let d = Dir::new("a");
    let sock = d.0.join("t1.sock");
    let (h, argv) = (holder(), echo());
    let l = echo_launch(&h, &argv, &d.0, r#"{"session": "t1", "kind": "shell", "cwd": "/x"}"#);

    let (mut t, fresh) = Term::open(&sock, Some(&l));
    assert!(fresh);
    t.see("ready");
    t.line("hello");
    t.see("got:hello");

    // the app quits: the program keeps running, nobody attached
    t.c.detach();
    drop(t);
    let until = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        let m = pty::probe(&sock).expect("holder is gone");
        if m.get("attached").and_then(|v| v.as_bool()) == Some(false) || Instant::now() > until {
            break m;
        }
        thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(meta["attached"], false);
    assert_eq!(meta["alive"], true);
    assert_eq!(meta["session"], "t1");
    assert!(meta["child"].is_u64() && meta["pid"].is_u64());

    // the app comes back: the last screen is redrawn, typing goes to the same program
    let (mut t2, fresh) = Term::open(&sock, None);
    assert!(!fresh);
    t2.see("got:hello");
    t2.line("again");
    t2.see("got:again");

    // another app attaches: it takes over, the first one hears that it was moved
    let (mut t3, _) = Term::open(&sock, None);
    assert!(t2.wait(10, |t| t.detached), "no D frame");
    t3.see("got:again");
    #[cfg(unix)]
    {
        t3.c.resize(30, 100).unwrap();
        t3.line("size");
        t3.see("size:30 100");
    }

    let found = pty::list(&d.0);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0]["session"], "t1");
    assert_eq!(found[0]["sock"], sock.to_string_lossy().as_ref());

    // closing the tab ends the program and the holder
    pty::kill(&sock);
    assert!(t3.wait(10, |t| t.closed), "attached app not told");
    wait_gone(&sock);
    assert!(pty::list(&d.0).is_empty());
}

#[test]
fn exit_code_reaches_the_attached_app() {
    let d = Dir::new("b");
    let sock = d.0.join("t2.sock");
    let (h, argv) = (holder(), echo());
    let l = echo_launch(&h, &argv, &d.0, r#"{"session": "t2", "kind": "claude"}"#);
    let (mut t, _) = Term::open(&sock, Some(&l));
    t.see("ready");
    t.line("exit 7");
    assert!(t.wait(20, |t| t.exit.is_some()), "no exit code:\n{}", t.text());
    assert_eq!(t.exit, Some(7));
    wait_gone(&sock);
}

#[test]
fn ended_with_nobody_attached_then_the_next_app_sees_the_last_screen() {
    let d = Dir::new("c");
    let sock = d.0.join("t3.sock");
    let (h, argv) = (holder(), echo());
    let l = echo_launch(&h, &argv, &d.0, r#"{"session": "t3", "kind": "claude"}"#);
    let (mut t, _) = Term::open(&sock, Some(&l));
    t.see("ready");
    t.line("bye");
    t.see("got:bye");
    t.line("later 3");
    t.c.detach();
    drop(t);
    thread::sleep(Duration::from_millis(3000));
    let m = pty::probe(&sock).expect("holder should wait for an app");
    assert_eq!(m["alive"], false);
    let (mut t2, fresh) = Term::open(&sock, None);
    assert!(!fresh);
    assert!(t2.wait(10, |t| t.exit.is_some()));
    assert_eq!(t2.exit, Some(3));
    assert!(t2.text().contains("got:bye"), "{}", t2.text());
    wait_gone(&sock);
}

#[test]
fn attach_only_without_a_holder() {
    let d = Dir::new("d");
    assert!(matches!(pty::open(&d.0.join("none.sock"), None), Err(pty::OpenError::NoHolder)));
}

#[test]
fn a_program_that_cannot_start_says_so() {
    let d = Dir::new("e");
    let sock = d.0.join("t5.sock");
    let h = holder();
    let argv = vec![d.0.join("no-such-program").to_string_lossy().into_owned()];
    let l = echo_launch(&h, &argv, &d.0, "{}");
    let (mut t, _) = Term::open(&sock, Some(&l));
    assert!(t.wait(20, |t| t.exit.is_some()), "no exit code:\n{}", t.text());
    assert_eq!(t.exit, Some(127));
    assert!(t.text().contains("no-such-program"), "{}", t.text());
    wait_gone(&sock);
}

/// The Swift app's holder (bin/ctxpty.py) and this one speak the same protocol: this client works with a
/// Python holder, and ctxpty.py's probe/list/kill work with a Rust holder.
#[cfg(unix)]
#[test]
fn same_protocol_as_ctxpty_py() {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../bin/ctxpty.py");
    let python = ["python3", "/usr/bin/python3"].into_iter().find(|p| std::process::Command::new(p).arg("-c").arg("1").output().is_ok_and(|o| o.status.success()));
    let Some(python) = python else {
        eprintln!("no python3, skipped");
        return;
    };
    let d = Dir::new("f");

    // this client, Python holder
    let sock = d.0.join("py.sock");
    let h: Vec<OsString> = vec![python.into(), "-I".into(), script.clone().into(), "_hold".into()];
    let argv = echo();
    let l = echo_launch(&h, &argv, &d.0, r#"{"session": "py", "kind": "shell"}"#);
    let (mut t, fresh) = Term::open(&sock, Some(&l));
    assert!(fresh);
    t.see("ready");
    t.line("hi");
    t.see("got:hi");
    t.c.detach();
    drop(t);
    let (mut t2, _) = Term::open(&sock, None);
    t2.see("got:hi");
    assert_eq!(pty::probe(&sock).expect("python holder")["session"], "py");
    pty::kill(&sock);
    assert!(t2.wait(10, |t| t.closed));

    // Rust holder, ctxpty.py commands
    let sock = d.0.join("rs.sock");
    let (h, argv) = (holder(), echo());
    let l = echo_launch(&h, &argv, &d.0, r#"{"session": "rs", "kind": "shell"}"#);
    let (mut t, _) = Term::open(&sock, Some(&l));
    t.see("ready");
    let py = |args: &[&str]| {
        let o = std::process::Command::new(python).arg("-I").arg(&script).args(args).output().unwrap();
        (o.status.code(), String::from_utf8_lossy(&o.stdout).into_owned())
    };
    let (code, out) = py(&["probe", "--sock", sock.to_str().unwrap()]);
    assert_eq!(code, Some(0), "{out}");
    let m: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(m["session"], "rs");
    assert_eq!(m["attached"], true);
    let (_, out) = py(&["list", "--dir", d.0.to_str().unwrap()]);
    assert!(out.contains("\"session\": \"rs\""), "{out}");
    py(&["kill", "--sock", sock.to_str().unwrap()]);
    assert!(t.wait(10, |t| t.closed));
    wait_gone(&sock);
}
