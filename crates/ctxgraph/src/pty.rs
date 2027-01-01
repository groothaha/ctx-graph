//! Terminal holders, the port of bin/ctxpty.py. Each app terminal tab runs inside a small holder
//! process that keeps it alive when the app quits; when the app comes back it attaches again and the
//! recent output is redrawn.
//!
//! Same socket protocol, file names and replay rules as ctxpty.py, so on macOS the Swift app and the
//! cross-platform app can attach to each other's holders.
//! Unix: a Unix socket at `<pty dir>/<id[..18]>.sock`. Windows: a named pipe whose name comes from that
//! path; the `.sock` file is only a marker, so `list` reads the folder the same way.
//!
//! Frames: [kind 1 byte][length 4 bytes BE][payload]
//!   client → holder: A (attach: rows,cols) I (input) W (resize) K (end) P (status) Q (detach)
//!   holder → client: R (redraw) O (output) X (exit code) D (attached elsewhere) S (status JSON)
//! Q is new here (ctxpty.py ignores it): a Windows pipe can't be shut down from one side while the other
//! side's reader is blocked, so the client says it's leaving and the holder closes its end.

use crate::{paths, pyjson, util};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use regex::bytes::Regex;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

/// Recent output kept for redrawing
pub const BUF_MAX: usize = 4 * 1024 * 1024;
/// Stop reading Claude's output while the attached app has this much unsent (backpressure)
const HIGH: usize = 4 * 1024 * 1024;
/// Claude ended with no app attached: wait this long for one to come and see the last screen
const LINGER: Duration = Duration::from_secs(15);
/// ctxpty.py's ALT_SCREEN
const ALT_SCREEN: [&str; 3] = ["47", "1047", "1049"];

static DEC_MODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[\?([0-9;]+)([hl])").unwrap());
static KITTY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[<>=][0-9;]*u").unwrap());
static MOK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[>4(?:;[0-9]*)?m").unwrap());

// ───────────────────────── paths ─────────────────────────

/// Holder socket folder. Unix socket paths are limited to about 104 bytes, so a long data folder
/// moves them to the temp folder (same rule and hash as the Mac app's Paths.ptyDir).
pub fn pty_dir() -> PathBuf {
    pty_dir_for(&paths::app_dir())
}

fn pty_dir_for(data: &Path) -> PathBuf {
    #[cfg(unix)]
    {
        let s = data.to_string_lossy();
        if s.len() + "/pty/".len() + 18 + 5 <= 100 {
            return data.join("pty");
        }
        let mut h: u32 = 2166136261;
        for b in s.as_bytes() {
            h = (h ^ *b as u32).wrapping_mul(16777619);
        }
        std::env::temp_dir().join(format!("ctxgraph-{h:x}"))
    }
    #[cfg(windows)]
    {
        data.join("pty")
    }
}

/// The holder for a conversation (or shell tab) id
pub fn sock_path(id: &str) -> PathBuf {
    pty_dir().join(format!("{}.sock", util::cprefix(id, 18)))
}

// ───────────────────────── frames ─────────────────────────

pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(5 + payload.len());
    v.push(kind);
    v.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    v.extend_from_slice(payload);
    v
}

pub fn size_bytes(rows: u16, cols: u16) -> [u8; 4] {
    let (r, c) = (rows.to_be_bytes(), cols.to_be_bytes());
    [r[0], r[1], c[0], c[1]]
}

fn read_size(p: &[u8]) -> Option<(u16, u16)> {
    (p.len() >= 4).then(|| (u16::from_be_bytes([p[0], p[1]]), u16::from_be_bytes([p[2], p[3]])))
}

/// Splits a byte stream into frames (a frame may arrive in pieces)
#[derive(Default)]
pub struct Frames {
    buf: Vec<u8>,
}

impl Frames {
    pub fn feed(&mut self, data: &[u8]) -> Vec<(u8, Vec<u8>)> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        let mut at = 0;
        while self.buf.len() - at >= 5 {
            let n = u32::from_be_bytes([self.buf[at + 1], self.buf[at + 2], self.buf[at + 3], self.buf[at + 4]]) as usize;
            if self.buf.len() - at < 5 + n {
                break;
            }
            out.push((self.buf[at], self.buf[at + 5..at + 5 + n].to_vec()));
            at += 5 + n;
        }
        self.buf.drain(..at);
        out
    }
}

// ───────────────────────── sockets / pipes ─────────────────────────

#[cfg(unix)]
mod ipc {
    use std::fs;
    use std::io;
    use std::net::Shutdown;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;
    use std::time::Duration;

    pub type Stream = UnixStream;
    pub struct Listener(UnixListener);

    pub fn connect(path: &Path) -> Option<Stream> {
        UnixStream::connect(path).ok()
    }

    /// Returns the listener and the socket file's inode (to notice when something deletes it)
    pub fn listen(path: &Path) -> io::Result<(Listener, u64)> {
        let _ = fs::remove_file(path);
        let l = UnixListener::bind(path)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        Ok((Listener(l), fs::metadata(path)?.ino()))
    }

    impl Listener {
        pub fn accept(&self) -> io::Result<Stream> {
            self.0.accept().map(|(s, _)| s)
        }
    }

    pub fn ino(path: &Path) -> Option<u64> {
        fs::metadata(path).ok().map(|m| m.ino())
    }

    pub fn shutdown(s: &Stream) {
        let _ = s.shutdown(Shutdown::Both);
    }

    pub fn set_timeout(s: &Stream, t: Option<Duration>) {
        let _ = s.set_read_timeout(t);
        let _ = s.set_write_timeout(t);
    }

    pub fn remove(path: &Path, ino: u64) {
        if self::ino(path) == Some(ino) {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(windows)]
mod ipc {
    use interprocess::local_socket::{GenericNamespaced, ListenerOptions, prelude::*};
    use std::fs;
    use std::io;
    use std::path::Path;
    use std::time::Duration;

    pub type Stream = interprocess::local_socket::Stream;
    pub struct Listener(interprocess::local_socket::Listener);

    /// \\.\pipe\ctxgraph-pty-<hash of the marker path>
    fn pipe_name(path: &Path) -> String {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in path.to_string_lossy().to_lowercase().as_bytes() {
            h = (h ^ *b as u64).wrapping_mul(0x100000001b3);
        }
        format!("ctxgraph-pty-{h:016x}")
    }

    pub fn connect(path: &Path) -> Option<Stream> {
        for _ in 0..40 {
            let name = pipe_name(path).to_ns_name::<GenericNamespaced>().ok()?;
            match Stream::connect(name) {
                Ok(s) => return Some(s),
                // ERROR_PIPE_BUSY: every instance is taken for a moment
                Err(e) if e.raw_os_error() == Some(231) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => return None,
            }
        }
        None
    }

    pub fn listen(path: &Path) -> io::Result<(Listener, u64)> {
        let name = pipe_name(path).to_ns_name::<GenericNamespaced>()?;
        let l = ListenerOptions::new().name(name).create_sync()?;
        fs::write(path, std::process::id().to_string())?;
        Ok((Listener(l), 0))
    }

    impl Listener {
        pub fn accept(&self) -> io::Result<Stream> {
            self.0.accept()
        }
    }

    pub fn ino(_path: &Path) -> Option<u64> {
        Some(0)
    }

    pub fn shutdown(_s: &Stream) {}

    pub fn set_timeout(s: &Stream, t: Option<Duration>) {
        let _ = s.set_recv_timeout(t);
        let _ = s.set_send_timeout(t);
    }

    pub fn remove(path: &Path, _ino: u64) {
        let _ = fs::remove_file(path);
    }
}

pub use ipc::Stream;

fn log(msg: &str) {
    eprintln!("{} {msg}", chrono::Local::now().format("%m-%d %H:%M:%S"));
}

// ───────────────────────── redraw buffer ─────────────────────────

/// The recent output an app gets when it attaches, plus the terminal modes that were switched on in
/// the part already cut off (alternate screen, cursor, mouse, keyboard protocols), so a redraw starts
/// in the same state.
#[derive(Default)]
pub struct Screen {
    pub buf: Vec<u8>,
    /// DEC modes at the end of the cut part, in first-seen order (like the Python dict)
    modes: Vec<(String, u8)>,
    kitty: Vec<Vec<u8>>,
    mok: Vec<u8>,
}

impl Screen {
    pub fn keep(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
        if self.buf.len() <= BUF_MAX + 256 * 1024 {
            return;
        }
        let mut cut = self.buf.len() - BUF_MAX;
        if let Some(nl) = util::find(&self.buf, b"\n", cut)
            && nl < cut + 64 * 1024
        {
            cut = nl + 1;
        }
        let gone: Vec<u8> = self.buf.drain(..cut).collect();
        for c in DEC_MODE.captures_iter(&gone) {
            let v = c[2][0];
            for n in c[1].split(|b| *b == b';') {
                if n.is_empty() {
                    continue;
                }
                let n = String::from_utf8_lossy(n).into_owned();
                match self.modes.iter_mut().find(|(k, _)| *k == n) {
                    Some(e) => e.1 = v,
                    None => self.modes.push((n, v)),
                }
            }
        }
        for m in KITTY.find_iter(&gone) {
            self.kitty.push(m.as_bytes().to_vec());
        }
        let k = self.kitty.len();
        if k > 32 {
            self.kitty.drain(..k - 32);
        }
        if let Some(m) = MOK.find_iter(&gone).last() {
            self.mok = m.as_bytes().to_vec();
        }
    }

    pub fn replay(&self) -> Vec<u8> {
        let mut pre = Vec::new();
        let alt: Vec<&str> = ALT_SCREEN.iter().copied().filter(|m| self.modes.iter().any(|(k, v)| k == m && *v == b'h')).collect();
        if let Some(m) = alt.last() {
            pre.extend_from_slice(format!("\x1b[?{m}h").as_bytes());
        }
        for (m, v) in &self.modes {
            if !ALT_SCREEN.contains(&m.as_str()) {
                pre.extend_from_slice(format!("\x1b[?{m}").as_bytes());
                pre.push(*v);
            }
        }
        pre.extend_from_slice(&self.mok);
        for k in &self.kitty {
            pre.extend_from_slice(k);
        }
        pre.extend_from_slice(&self.buf);
        pre
    }
}

// ───────────────────────── holder ─────────────────────────

enum Ev {
    Out(Vec<u8>),
    OutEof,
    Exit(i32),
    Accept(u64, Arc<Stream>),
    Frame(u64, u8, Vec<u8>),
    Gone(u64),
}

struct Conn {
    tx: mpsc::Sender<Vec<u8>>,
    pending: Arc<AtomicUsize>,
}

struct Holder {
    path: PathBuf,
    ino: u64,
    meta: Map<String, Value>,
    screen: Screen,
    conns: HashMap<u64, Conn>,
    /// closed connections whose writer may still be sending
    flushing: Vec<Arc<AtomicUsize>>,
    attached: Option<u64>,
    attached_pending: Arc<Mutex<Option<Arc<AtomicUsize>>>>,
    status: Option<i32>,
    finalized: bool,
    out_eof: bool,
    ended_at: Option<Instant>,
    drain_until: Option<Instant>,
    kill_at: Option<Instant>,
    /// the connection that asked to end (K): closing it on the way out tells it we're done
    killer: Option<u64>,
    /// the attached app got the exit code
    delivered: bool,
    pid: Option<u32>,
    master: Option<Box<dyn MasterPty + Send>>,
    to_child: Option<mpsc::Sender<Vec<u8>>>,
    #[cfg(windows)]
    child_killer: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    /// still waiting for ConPTY's first cursor-position question
    #[cfg(windows)]
    cursor_query: bool,
    ev_tx: mpsc::Sender<Ev>,
    next_id: Arc<AtomicU64>,
    readers: Arc<AtomicUsize>,
    last_check: Instant,
}

impl Holder {
    fn start(path: &Path, mut meta: Map<String, Value>, rows: u16, cols: u16, argv: &[String]) -> io::Result<(Holder, mpsc::Receiver<Ev>)> {
        let (ev_tx, ev_rx) = mpsc::channel();
        let (listener, ino) = ipc::listen(path)?;
        let next_id = Arc::new(AtomicU64::new(1));
        let readers = Arc::new(AtomicUsize::new(0));
        spawn_accept(listener, ev_tx.clone(), next_id.clone(), readers.clone());

        let pair = native_pty_system()
            .openpty(PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 })
            .map_err(io::Error::other)?;
        let mut cmd = CommandBuilder::new(&argv[0]);
        cmd.args(&argv[1..]);
        if let Ok(d) = std::env::current_dir() {
            cmd.cwd(d);
        }
        let attached_pending: Arc<Mutex<Option<Arc<AtomicUsize>>>> = Arc::new(Mutex::new(None));
        let mut h = Holder {
            path: path.to_path_buf(),
            ino,
            meta: Map::new(),
            screen: Screen::default(),
            conns: HashMap::new(),
            flushing: Vec::new(),
            attached: None,
            attached_pending: attached_pending.clone(),
            status: None,
            finalized: false,
            out_eof: false,
            ended_at: None,
            drain_until: None,
            kill_at: None,
            killer: None,
            delivered: false,
            pid: None,
            master: None,
            to_child: None,
            #[cfg(windows)]
            child_killer: None,
            #[cfg(windows)]
            cursor_query: true,
            ev_tx: ev_tx.clone(),
            next_id,
            readers,
            last_check: Instant::now(),
        };
        match pair.slave.spawn_command(cmd) {
            Ok(child) => {
                let pid = child.process_id();
                h.pid = pid;
                #[cfg(windows)]
                {
                    h.child_killer = Some(child.clone_killer());
                }
                spawn_waiter(child, pid, ev_tx.clone());
                let mut reader = pair.master.try_clone_reader().map_err(io::Error::other)?;
                let tx = ev_tx.clone();
                thread::spawn(move || {
                    let mut b = vec![0u8; 65536];
                    loop {
                        // backpressure: let the attached app catch up first
                        loop {
                            let p = attached_pending.lock().unwrap_or_else(|e| e.into_inner()).clone();
                            match p {
                                Some(p) if p.load(Ordering::SeqCst) > HIGH => thread::sleep(Duration::from_millis(10)),
                                _ => break,
                            }
                        }
                        match reader.read(&mut b) {
                            Ok(0) => break,
                            Ok(n) => {
                                if tx.send(Ev::Out(b[..n].to_vec())).is_err() {
                                    return;
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                    let _ = tx.send(Ev::OutEof);
                });
                let mut writer = pair.master.take_writer().map_err(io::Error::other)?;
                let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>();
                thread::spawn(move || {
                    for d in in_rx {
                        let _ = writer.write_all(&d).and_then(|_| writer.flush());
                    }
                    // the writer sends EOF to the program when dropped; only happens when the holder ends
                    std::mem::forget(writer);
                });
                h.to_child = Some(in_tx);
                h.master = Some(pair.master);
            }
            Err(e) => {
                // like ctxpty.py's child: show why on the screen and end with 127
                let msg = format!("ctxpty: {} {}: {e}\r\n", argv[0], tr!("실행 실패", "could not start"));
                h.screen.keep(msg.as_bytes());
                h.status = Some(127);
                h.finalized = true;
                h.out_eof = true;
                h.ended_at = Some(Instant::now());
            }
        }
        drop(pair.slave);
        meta.insert("pid".into(), Value::from(std::process::id()));
        meta.insert("child".into(), h.pid.map(Value::from).unwrap_or(Value::Null));
        meta.insert("started".into(), Value::from(util::now()));
        h.meta = meta;
        Ok((h, ev_rx))
    }

    fn send(&self, id: u64, kind: u8, payload: &[u8]) {
        if let Some(c) = self.conns.get(&id) {
            let f = frame(kind, payload);
            c.pending.fetch_add(f.len(), Ordering::SeqCst);
            if c.tx.send(f).is_err() {
                c.pending.store(0, Ordering::SeqCst);
            }
        }
    }

    fn set_attached(&mut self, id: Option<u64>) {
        self.attached = id;
        let p = id.and_then(|i| self.conns.get(&i)).map(|c| c.pending.clone());
        *self.attached_pending.lock().unwrap_or_else(|e| e.into_inner()) = p;
    }

    /// Stop reading from it; the writer sends what's queued and then closes the socket
    fn close(&mut self, id: u64) {
        if let Some(c) = self.conns.remove(&id) {
            self.flushing.push(c.pending);
        }
        if self.attached == Some(id) {
            self.set_attached(None);
        }
    }

    fn add_conn(&mut self, id: u64, s: Arc<Stream>) {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let pending = Arc::new(AtomicUsize::new(0));
        let p = pending.clone();
        thread::spawn(move || {
            let mut ok = true;
            for b in rx {
                if ok && (&*s).write_all(&b).is_err() {
                    ok = false;
                }
                p.fetch_sub(b.len(), Ordering::SeqCst);
            }
            ipc::shutdown(&s);
        });
        self.conns.insert(id, Conn { tx, pending });
    }

    fn resize(&self, rows: u16, cols: u16) {
        if let Some(m) = &self.master
            && rows > 0
            && cols > 0
        {
            let _ = m.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    fn code_bytes(&self) -> [u8; 4] {
        self.status.unwrap_or(0).to_be_bytes()
    }

    fn on_frame(&mut self, id: u64, kind: u8, p: Vec<u8>) {
        if !self.conns.contains_key(&id) {
            return;
        }
        match kind {
            b'A' => {
                if let Some(old) = self.attached
                    && old != id
                {
                    self.send(old, b'D', &[]);
                    self.close(old);
                }
                self.set_attached(Some(id));
                if let Some((r, c)) = read_size(&p) {
                    self.resize(r, c);
                }
                self.send(id, b'R', &self.screen.replay());
                if self.finalized {
                    self.send(id, b'X', &self.code_bytes());
                    self.close(id);
                    self.delivered = true;
                }
            }
            b'I' => {
                if self.attached == Some(id)
                    && self.status.is_none()
                    && let Some(tx) = &self.to_child
                {
                    let _ = tx.send(p);
                }
            }
            b'W' => {
                if self.attached == Some(id)
                    && let Some((r, c)) = read_size(&p)
                {
                    self.resize(r, c);
                }
            }
            b'K' => {
                if self.status.is_none() && self.kill_at.is_none() {
                    self.end_child();
                    self.kill_at = Some(Instant::now() + Duration::from_secs(4));
                }
                self.killer = Some(id);
            }
            b'P' => {
                let mut info = self.meta.clone();
                info.insert("attached".into(), Value::Bool(self.attached.is_some()));
                info.insert("alive".into(), Value::Bool(self.status.is_none()));
                self.send(id, b'S', pyjson::dumps_ascii(&Value::Object(info)).as_bytes());
                self.close(id);
            }
            b'Q' => self.close(id),
            _ => {}
        }
    }

    /// Tab closed: a shell gets SIGHUP like a closed terminal window (it passes it to its jobs),
    /// Claude gets SIGTERM. Windows: closing the pseudo console sends CTRL_CLOSE_EVENT.
    fn end_child(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let sig = if self.meta.get("kind").and_then(Value::as_str) == Some("shell") { libc::SIGHUP } else { libc::SIGTERM };
            unsafe {
                libc::kill(pid as i32, sig);
            }
        }
        #[cfg(windows)]
        if let Some(m) = self.master.take() {
            thread::spawn(move || drop(m)); // may wait until the output is read
        }
    }

    fn force_kill(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            unsafe {
                libc::killpg(pid as i32, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        if let Some(k) = self.child_killer.as_mut() {
            let _ = k.kill();
        }
    }

    /// The program ended and its last output is in: tell the attached app, close everything
    fn finalize(&mut self) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        let ids: Vec<u64> = self.conns.keys().copied().collect();
        for id in ids {
            if Some(id) == self.attached {
                self.send(id, b'X', &self.code_bytes());
                self.delivered = true;
            }
            self.close(id);
        }
        #[cfg(windows)]
        if let Some(m) = self.master.take() {
            thread::spawn(move || drop(m));
        }
    }

    fn on(&mut self, ev: Ev) {
        match ev {
            Ev::Out(d) => {
                #[cfg(windows)]
                let d = self.answer_cursor_query(d);
                self.screen.keep(&d);
                if let Some(a) = self.attached {
                    self.send(a, b'O', &d);
                }
            }
            Ev::OutEof => {
                self.out_eof = true;
                if self.status.is_some() {
                    self.finalize();
                }
            }
            Ev::Exit(code) => {
                if self.status.is_none() {
                    let now = Instant::now();
                    self.status = Some(code);
                    self.ended_at = Some(now);
                    // output still on its way (a shell job may keep the pty open, so don't wait for EOF forever)
                    self.drain_until = Some(now + Duration::from_millis(300));
                    if self.out_eof {
                        self.finalize();
                    }
                }
            }
            Ev::Accept(id, s) => self.add_conn(id, s),
            Ev::Frame(id, k, p) => self.on_frame(id, k, p),
            Ev::Gone(id) => self.close(id),
        }
    }

    /// ConPTY (started with INHERIT_CURSOR) first asks the terminal where the cursor is and waits for
    /// the answer. The holder has no terminal of its own, so it answers for the fresh console itself
    /// and keeps the question out of the redraw buffer.
    #[cfg(windows)]
    fn answer_cursor_query(&mut self, mut d: Vec<u8>) -> Vec<u8> {
        if !self.cursor_query {
            return d;
        }
        if let Some(i) = util::find(&d, b"\x1b[6n", 0) {
            d.drain(i..i + 4);
            if let Some(tx) = &self.to_child {
                let _ = tx.send(b"\x1b[1;1R".to_vec());
            }
            self.cursor_query = false;
        } else if self.last_check.elapsed() > Duration::from_secs(5) {
            self.cursor_query = false;
        }
        d
    }

    fn sending(&self) -> bool {
        self.conns.values().any(|c| c.pending.load(Ordering::SeqCst) > 0) || self.flushing.iter().any(|p| p.load(Ordering::SeqCst) > 0)
    }

    /// Timers. true = time to go.
    fn tick(&mut self) -> bool {
        let now = Instant::now();
        if !self.finalized
            && let Some(t) = self.drain_until
            && now >= t
        {
            self.finalize();
        }
        if self.status.is_none()
            && let Some(t) = self.kill_at
            && now >= t
        {
            self.force_kill();
            self.kill_at = Some(now + Duration::from_secs(2));
        }
        self.flushing.retain(|p| p.load(Ordering::SeqCst) > 0);
        if self.finalized {
            let ended = self.ended_at.map(|t| now - t).unwrap_or_default();
            // the exit code reached the app, or the tab was closed: go now. Nobody attached: wait a little
            // so an app that comes back soon still sees the last screen and the exit code.
            if !self.sending() && (self.delivered || self.killer.is_some() || ended > LINGER) {
                return true;
            }
            if ended > LINGER + Duration::from_secs(10) {
                return true; // an app that stopped reading doesn't keep us forever
            }
        }
        #[cfg(unix)]
        if now - self.last_check >= Duration::from_secs(30) {
            self.last_check = now;
            // the socket file was deleted (temp folder cleanup and the like): make it again
            if ipc::ino(&self.path) != Some(self.ino) {
                match ipc::listen(&self.path) {
                    Ok((l, ino)) => {
                        self.ino = ino;
                        spawn_accept(l, self.ev_tx.clone(), self.next_id.clone(), self.readers.clone());
                        log(&format!("socket made again {}", self.path.display()));
                    }
                    Err(e) => log(&format!("could not make the socket again: {e}")),
                }
            }
        }
        #[cfg(windows)]
        let _ = self.last_check;
        false
    }

    fn run(mut self, rx: mpsc::Receiver<Ev>) {
        loop {
            match rx.recv_timeout(Duration::from_millis(250)) {
                Ok(ev) => {
                    self.on(ev);
                    while let Ok(ev) = rx.try_recv() {
                        self.on(ev);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            if self.tick() {
                break;
            }
        }
        let ids: Vec<u64> = self.conns.keys().copied().collect();
        for id in ids {
            self.close(id);
        }
        // let the last frames (the exit code) reach the apps before the process ends
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until && (self.sending() || self.readers.load(Ordering::SeqCst) > 0) {
            while let Ok(ev) = rx.try_recv() {
                if let Ev::Gone(id) = ev {
                    self.close(id);
                }
            }
            thread::sleep(Duration::from_millis(20));
        }
        ipc::remove(&self.path, self.ino);
    }
}

fn spawn_accept(l: ipc::Listener, tx: mpsc::Sender<Ev>, next: Arc<AtomicU64>, readers: Arc<AtomicUsize>) {
    thread::spawn(move || {
        loop {
            match l.accept() {
                Ok(s) => {
                    let id = next.fetch_add(1, Ordering::SeqCst);
                    let s = Arc::new(s);
                    // Accept goes in before the reader can send anything for this connection
                    if tx.send(Ev::Accept(id, s.clone())).is_err() {
                        return;
                    }
                    spawn_reader(id, s, tx.clone(), readers.clone());
                }
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
    });
}

fn spawn_reader(id: u64, s: Arc<Stream>, tx: mpsc::Sender<Ev>, readers: Arc<AtomicUsize>) {
    readers.fetch_add(1, Ordering::SeqCst);
    thread::spawn(move || {
        let mut fr = Frames::default();
        let mut b = vec![0u8; 65536];
        'read: loop {
            match (&*s).read(&mut b) {
                Ok(0) => break,
                Ok(n) => {
                    for (k, p) in fr.feed(&b[..n]) {
                        if tx.send(Ev::Frame(id, k, p)).is_err() || k == b'Q' {
                            break 'read;
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(Ev::Gone(id));
        drop(s);
        readers.fetch_sub(1, Ordering::SeqCst);
    });
}

#[cfg(unix)]
fn spawn_waiter(child: Box<dyn portable_pty::Child + Send + Sync>, pid: Option<u32>, tx: mpsc::Sender<Ev>) {
    thread::spawn(move || {
        let code = match pid {
            Some(pid) => loop {
                let mut st: libc::c_int = 0;
                let r = unsafe { libc::waitpid(pid as i32, &mut st, 0) };
                if r == pid as i32 {
                    // os.waitstatus_to_exitcode: exit code, or minus the signal number
                    break if libc::WIFEXITED(st) {
                        libc::WEXITSTATUS(st)
                    } else if libc::WIFSIGNALED(st) {
                        -libc::WTERMSIG(st)
                    } else {
                        0
                    };
                }
                if r == -1 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                    break 0;
                }
            },
            None => 0,
        };
        drop(child);
        let _ = tx.send(Ev::Exit(code));
    });
}

#[cfg(windows)]
fn spawn_waiter(mut child: Box<dyn portable_pty::Child + Send + Sync>, _pid: Option<u32>, tx: mpsc::Sender<Ev>) {
    thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(0);
        let _ = tx.send(Ev::Exit(code));
    });
}

struct Opts {
    sock: Option<PathBuf>,
    meta: String,
    rows: u16,
    cols: u16,
    dir: Option<PathBuf>,
    cmd: Vec<String>,
}

fn parse(args: &[String]) -> Opts {
    let mut o = Opts { sock: None, meta: "{}".into(), rows: 40, cols: 100, dir: None, cmd: Vec::new() };
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let v = args.get(i + 1).cloned().unwrap_or_default();
        match a {
            "--" => {
                o.cmd = args[i + 1..].to_vec();
                break;
            }
            "--sock" => o.sock = Some(PathBuf::from(v)),
            "--meta" => o.meta = v,
            "--rows" => o.rows = v.parse().unwrap_or(40),
            "--cols" => o.cols = v.parse().unwrap_or(100),
            "--dir" => o.dir = Some(PathBuf::from(v)),
            _ => {
                o.cmd = args[i..].to_vec();
                break;
            }
        }
        i += 2;
    }
    o
}

/// `pty _hold`: become the holder (started by `open`, never by hand)
fn hold_main(args: &[String]) -> i32 {
    let o = parse(args);
    let (Some(sock), false) = (o.sock, o.cmd.is_empty()) else {
        eprintln!("ctxpty _hold: --sock and a command after -- are needed");
        return 2;
    };
    #[cfg(unix)]
    unsafe {
        // fork once more so the holder isn't the starter's child (ctxpty.py does the same)
        if libc::fork() > 0 {
            libc::_exit(0);
        }
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGINT, libc::SIG_IGN);
    }
    let meta = match serde_json::from_str::<Value>(&o.meta) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let (h, rx) = match Holder::start(&sock, meta, o.rows, o.cols, &o.cmd) {
        Ok(x) => x,
        Err(e) => {
            log(&format!("holder did not start {}: {e}", sock.display()));
            return 1;
        }
    };
    let pid = h.pid;
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h.run(rx))).is_err() {
        log(&format!("holder error {}", sock.display()));
        #[cfg(unix)]
        if let Some(pid) = pid {
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
        }
        #[cfg(windows)]
        let _ = pid;
    }
    0
}

// ───────────────────────── client ─────────────────────────

/// How to start a holder when there is none
pub struct Launch<'a> {
    /// the program and leading arguments that run `pty _hold` (the ctxgraph binary, or the app itself)
    pub holder: &'a [OsString],
    /// JSON object kept by the holder and returned by probe/list (session, kind, cwd, model…)
    pub meta: &'a str,
    /// what runs inside
    pub argv: &'a [String],
    pub cwd: Option<&'a Path>,
    /// the whole environment for the program; None = this process's
    pub env: Option<&'a [(String, String)]>,
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug)]
pub enum OpenError {
    /// attach only, and no holder is running
    NoHolder,
    Failed(String),
}

/// A connection to a holder. Thread-safe: one thread reads frames, others send.
pub struct Client {
    stream: Arc<Stream>,
    wlock: Mutex<()>,
}

impl Client {
    fn new(s: Stream) -> Client {
        Client { stream: Arc::new(s), wlock: Mutex::new(()) }
    }

    pub fn send(&self, kind: u8, payload: &[u8]) -> io::Result<()> {
        let _g = self.wlock.lock().unwrap_or_else(|e| e.into_inner());
        (&*self.stream).write_all(&frame(kind, payload))
    }

    pub fn attach(&self, rows: u16, cols: u16) -> io::Result<()> {
        self.send(b'A', &size_bytes(rows, cols))
    }

    pub fn input(&self, data: &[u8]) -> io::Result<()> {
        self.send(b'I', data)
    }

    pub fn resize(&self, rows: u16, cols: u16) -> io::Result<()> {
        self.send(b'W', &size_bytes(rows, cols))
    }

    /// End the program inside (closing the tab). The holder closes the connection when it's gone.
    pub fn end(&self) -> io::Result<()> {
        self.send(b'K', &[])
    }

    /// Leave the program running and let go of it
    pub fn detach(&self) {
        let _ = self.send(b'Q', &[]);
        ipc::shutdown(&self.stream);
    }

    /// Blocking frame reader (run it on its own thread); ends when the holder closes the connection
    pub fn frames(&self) -> FrameReader {
        FrameReader { stream: self.stream.clone(), fr: Frames::default(), queue: Default::default(), buf: vec![0u8; 262144] }
    }
}

pub struct FrameReader {
    stream: Arc<Stream>,
    fr: Frames,
    queue: std::collections::VecDeque<(u8, Vec<u8>)>,
    buf: Vec<u8>,
}

impl Iterator for FrameReader {
    type Item = (u8, Vec<u8>);
    fn next(&mut self) -> Option<(u8, Vec<u8>)> {
        loop {
            if let Some(f) = self.queue.pop_front() {
                return Some(f);
            }
            match (&*self.stream).read(&mut self.buf) {
                Ok(0) => return None,
                Ok(n) => {
                    let got = self.fr.feed(&self.buf[..n]);
                    self.queue.extend(got);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
        }
    }
}

pub fn connect(sock: &Path) -> Option<Client> {
    ipc::connect(sock).map(Client::new)
}

/// Attach to the holder at `sock`, starting it first when there is none and `launch` says how.
/// Ok((client, fresh)): fresh = this call started the holder. Doesn't send A; call attach next.
pub fn open(sock: &Path, launch: Option<&Launch>) -> Result<(Client, bool), OpenError> {
    let dir = sock.parent().unwrap_or(Path::new("."));
    make_dir(dir);
    if let Some(c) = connect(sock) {
        return Ok((c, false));
    }
    let Some(l) = launch else { return Err(OpenError::NoHolder) };
    let lock_path = PathBuf::from(format!("{}.lock", sock.display()));
    let lockf = std::fs::OpenOptions::new().create(true).append(true).open(&lock_path).map_err(|e| OpenError::Failed(e.to_string()))?;
    let _ = lockf.lock();
    let mut conn = connect(sock);
    if conn.is_none() {
        if let Err(e) = spawn_holder(sock, l) {
            let _ = lockf.unlock();
            return Err(OpenError::Failed(e.to_string()));
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        while conn.is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(30));
            conn = connect(sock);
        }
    }
    let _ = lockf.unlock();
    match conn {
        Some(c) => Ok((c, true)),
        None => Err(OpenError::Failed(tr!("터미널 보관자를 시작하지 못했어요", "the terminal holder did not start"))),
    }
}

fn make_dir(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
}

fn spawn_holder(sock: &Path, l: &Launch) -> io::Result<()> {
    let (prog, lead) = l.holder.split_first().ok_or_else(|| io::Error::other("no holder program"))?;
    let mut cmd = Command::new(prog);
    cmd.args(lead)
        .arg("--sock")
        .arg(sock)
        .arg("--meta")
        .arg(l.meta)
        .arg("--rows")
        .arg(l.rows.to_string())
        .arg("--cols")
        .arg(l.cols.to_string())
        .arg("--")
        .args(l.argv);
    if let Some(d) = l.cwd {
        cmd.current_dir(d);
    }
    cmd.env_clear();
    match l.env {
        Some(env) => cmd.envs(env.iter().map(|(k, v)| (k, v))),
        None => cmd.envs(crate::procs::host_env()),
    };
    let log = sock.parent().and_then(|d| std::fs::OpenOptions::new().create(true).append(true).open(d.join("ctxpty.log")).ok());
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(log.map(Stdio::from).unwrap_or_else(Stdio::null));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        // the first process forks the holder and exits at once
        let mut p = cmd.spawn()?;
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if p.try_wait()?.is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        thread::spawn(move || p.wait()); // reap it if it was slow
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
            cmd.spawn()?;
        }
    }
    Ok(())
}

/// One request (P) and its answer. None = no holder there; Some(empty) = it didn't answer.
fn ask(sock: &Path, kind: u8, wait: Duration) -> Option<Vec<u8>> {
    let s = ipc::connect(sock)?;
    ipc::set_timeout(&s, Some(wait));
    let c = Client::new(s);
    if c.send(kind, &[]).is_err() {
        return Some(Vec::new());
    }
    for (k, p) in c.frames() {
        if k == b'S' {
            return Some(p);
        }
    }
    Some(Vec::new())
}

/// The holder's meta (session, kind, cwd, pid, child, attached, alive…) if one is running
pub fn probe(sock: &Path) -> Option<Map<String, Value>> {
    match ask(sock, b'P', Duration::from_secs(3)) {
        Some(r) if !r.is_empty() => match serde_json::from_slice::<Value>(&r) {
            Ok(Value::Object(m)) => Some(m),
            _ => Some(Map::new()),
        },
        _ => None,
    }
}

/// End the program in the holder and wait until it's gone (at most 10 s)
pub fn kill(sock: &Path) {
    let Some(s) = ipc::connect(sock) else { return };
    ipc::set_timeout(&s, Some(Duration::from_secs(10)));
    let c = Client::new(s);
    if c.end().is_ok() {
        for _ in c.frames() {}
    }
}

fn mtime_age(p: &Path) -> f64 {
    std::fs::symlink_metadata(p).map(|m| util::now() - util::mtime(&m)).unwrap_or(0.0)
}

fn sorted_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.sort();
    names
}

/// Running holders in a folder, each with its meta and "sock". Cleans up files left by ended ones.
pub fn list(dir: &Path) -> Vec<Value> {
    let names = sorted_names(dir);
    let mut out = Vec::new();
    for n in &names {
        if let Some(base) = n.strip_suffix(".lock")
            && base.ends_with(".sock")
        {
            if !names.iter().any(|m| m == base) {
                let p = dir.join(n);
                if mtime_age(&p) > 60.0 {
                    let _ = std::fs::remove_file(p); // lock file of an ended conversation
                }
            }
            continue;
        }
        if !n.ends_with(".sock") {
            continue;
        }
        let p = dir.join(n);
        match ask(&p, b'P', Duration::from_secs(2)) {
            Some(r) if !r.is_empty() => {
                if let Ok(Value::Object(mut m)) = serde_json::from_slice::<Value>(&r) {
                    m.insert("sock".into(), Value::String(p.to_string_lossy().into_owned()));
                    out.push(Value::Object(m));
                }
            }
            // nobody behind it (could be one being made, so old ones only)
            None if mtime_age(&p) > 30.0 => {
                let _ = std::fs::remove_file(&p);
            }
            _ => {}
        }
    }
    out
}

/// The current branch of the git work tree containing d (the first 7 of the commit when detached)
pub fn git_branch(d: &Path) -> Option<String> {
    let mut d = std::fs::canonicalize(d).ok()?;
    loop {
        let g = d.join(".git");
        let mut head = None;
        if g.is_dir() {
            head = Some(g.join("HEAD"));
        } else if g.is_file()
            && let Ok(r) = std::fs::read_to_string(&g)
            && let Some(gd) = r.trim().strip_prefix("gitdir:")
        {
            let gd = Path::new(gd.trim());
            head = Some(if gd.is_absolute() { gd.join("HEAD") } else { d.join(gd).join("HEAD") });
        }
        if let Some(h) = head {
            let h = std::fs::read_to_string(h).ok()?;
            let h = h.trim();
            return Some(if let Some(b) = h.strip_prefix("ref: refs/heads/") {
                b.to_string()
            } else if let Some(r) = h.strip_prefix("ref: ") {
                r.to_string()
            } else {
                util::cprefix(h, 7).to_string()
            });
        }
        if !d.pop() {
            return None;
        }
    }
}

/// Per holder: the folder its program is in now, git branch, listening ports, number of processes under it
pub fn info(dir: &Path) -> Vec<Value> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut holders = Vec::new();
    for n in sorted_names(dir) {
        if n.ends_with(".sock")
            && let Some(r) = ask(&dir.join(&n), b'P', Duration::from_millis(1500))
            && let Ok(Value::Object(m)) = serde_json::from_slice::<Value>(&r)
        {
            holders.push(m);
        }
    }
    let Ok(mut sys) = System::new() else { return Vec::new() };
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always));
    let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, p) in sys.processes() {
        if let Some(pp) = p.parent() {
            kids.entry(pp.as_u32()).or_default().push(pid.as_u32());
        }
    }
    let mut trees: HashMap<u32, Vec<u32>> = HashMap::new();
    for h in &holders {
        let Some(root) = h.get("child").and_then(Value::as_u64) else { continue };
        let root = root as u32;
        let mut seen = Vec::new();
        let mut stack = kids.get(&root).cloned().unwrap_or_default();
        while let Some(p) = stack.pop() {
            if seen.contains(&p) {
                continue;
            }
            seen.push(p);
            stack.extend(kids.get(&p).cloned().unwrap_or_default());
        }
        trees.insert(root, seen);
    }
    let all: Vec<u32> = trees.iter().flat_map(|(r, ps)| std::iter::once(*r).chain(ps.iter().copied())).collect();
    let ports = listening_ports(&all);
    let mut out = Vec::new();
    for h in &holders {
        let Some(root) = h.get("child").and_then(Value::as_u64).map(|r| r as u32) else { continue };
        let Some(tree) = trees.get(&root) else { continue };
        if sys.process(sysinfo::Pid::from_u32(root)).is_none() {
            continue;
        }
        let cwd = sys
            .process(sysinfo::Pid::from_u32(root))
            .and_then(|p| p.cwd())
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| h.get("cwd").and_then(Value::as_str).map(String::from));
        let mut ps: Vec<u16> = std::iter::once(root).chain(tree.iter().copied()).flat_map(|p| ports.get(&p).cloned().unwrap_or_default()).collect();
        ps.sort();
        ps.dedup();
        let mut m = Map::new();
        m.insert("session".into(), h.get("session").cloned().unwrap_or(Value::Null));
        m.insert("cwd".into(), cwd.clone().map(Value::String).unwrap_or(Value::Null));
        m.insert("branch".into(), cwd.as_deref().and_then(|c| git_branch(Path::new(c))).map(Value::String).unwrap_or(Value::Null));
        m.insert("ports".into(), Value::Array(ps.into_iter().map(Value::from).collect()));
        m.insert("procs".into(), Value::from(tree.len()));
        out.push(Value::Object(m));
    }
    out
}

/// TCP ports in LISTEN by pid (lsof; none on Windows for now)
fn listening_ports(pids: &[u32]) -> HashMap<u32, Vec<u16>> {
    let mut ports: HashMap<u32, Vec<u16>> = HashMap::new();
    #[cfg(unix)]
    if !pids.is_empty() {
        let list = pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
        let lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].into_iter().find(|p| Path::new(p).exists()).unwrap_or("lsof");
        let out = Command::new(lsof).env_clear().envs(crate::procs::host_env()).args(["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fpn", "-p", &list]).stderr(Stdio::null()).output();
        if let Ok(o) = out {
            let mut pid = None;
            for line in String::from_utf8_lossy(&o.stdout).lines() {
                if let Some(p) = line.strip_prefix('p') {
                    pid = p.parse::<u32>().ok();
                } else if let (Some(n), Some(pid)) = (line.strip_prefix('n'), pid)
                    && let Some(port) = n.rsplit(':').next().and_then(|p| p.parse::<u16>().ok())
                {
                    ports.entry(pid).or_default().push(port);
                }
            }
        }
    }
    #[cfg(windows)]
    let _ = pids;
    ports
}

// ───────────────────────── CLI ─────────────────────────

const USAGE: &str = "usage: ctxgraph pty probe|kill --sock PATH | list|info [--dir DIR] | dir";

/// `ctxgraph pty …`
pub fn cli(args: &[String]) -> i32 {
    let Some((sub, rest)) = args.split_first() else {
        eprintln!("{USAGE}");
        return 2;
    };
    let o = parse(rest);
    let dir = o.dir.clone().unwrap_or_else(pty_dir);
    match sub.as_str() {
        "_hold" => hold_main(rest),
        "_echo" => echo_main(),
        "dir" => {
            println!("{}", pty_dir().display());
            0
        }
        "probe" => match o.sock.as_deref().and_then(probe) {
            Some(m) => {
                println!("{}", pyjson::dumps_ascii(&Value::Object(m)));
                0
            }
            None => 1,
        },
        "kill" => {
            if let Some(s) = o.sock.as_deref() {
                kill(s);
            }
            0
        }
        "list" => {
            println!("{}", pyjson::dumps(&Value::Array(list(&dir))));
            0
        }
        "info" => {
            println!("{}", pyjson::dumps(&Value::Array(info(&dir))));
            0
        }
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

/// `pty _echo`: a small program for the holder tests (same on every OS).
/// Prints "ready", then for each line: "exit N" ends with N, "later N" ends with N after 1.5 s,
/// "size" prints rows and columns, "spam N" prints N long lines, anything else "got:<line>".
fn echo_main() -> i32 {
    let mut out = io::stdout();
    let _ = writeln!(out, "ready");
    let _ = out.flush();
    for line in io::stdin().lock().lines() {
        let Ok(l) = line else { break };
        let l = l.trim_end_matches(['\r', '\n']);
        if let Some(n) = l.strip_prefix("exit ") {
            return n.trim().parse().unwrap_or(0);
        }
        if let Some(n) = l.strip_prefix("later ") {
            // end with N in 1.5 s (time for the test to detach first)
            thread::sleep(Duration::from_millis(1500));
            return n.trim().parse().unwrap_or(0);
        }
        if l == "size" {
            let _ = writeln!(out, "size:{}", term_size());
        } else if let Some(n) = l.strip_prefix("spam ") {
            // n lines of 100 characters (to test trimming the redraw buffer)
            let n: usize = n.trim().parse().unwrap_or(0);
            let row = "x".repeat(99);
            for i in 0..n {
                let _ = writeln!(out, "{i:08}{row}");
            }
            let _ = writeln!(out, "spam done");
        } else {
            let _ = writeln!(out, "got:{l}");
        }
        let _ = out.flush();
    }
    0
}

#[cfg(unix)]
fn term_size() -> String {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    if unsafe { libc::ioctl(0, libc::TIOCGWINSZ, &mut ws) } == 0 {
        format!("{} {}", ws.ws_row, ws.ws_col)
    } else {
        "?".into()
    }
}

#[cfg(windows)]
fn term_size() -> String {
    "?".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_arrive_in_pieces() {
        let mut f = Frames::default();
        let mut all = frame(b'O', b"hello");
        all.extend(frame(b'X', &7i32.to_be_bytes()));
        let (a, b) = all.split_at(3);
        assert!(f.feed(a).is_empty());
        let got = f.feed(b);
        assert_eq!(got, vec![(b'O', b"hello".to_vec()), (b'X', vec![0, 0, 0, 7])]);
    }

    #[test]
    fn redraw_keeps_modes_from_the_cut_part() {
        let mut s = Screen::default();
        s.keep(b"\x1b[?1049h\x1b[?25l\x1b[>1u\x1b[>4;2m");
        let line = [b'x'; 99];
        for _ in 0..(BUF_MAX / 100 + 4000) {
            s.keep(&line);
            s.keep(b"\n");
        }
        s.keep(b"tail");
        let r = s.replay();
        assert!(r.starts_with(b"\x1b[?1049h\x1b[?25l\x1b[>4;2m\x1b[>1u"), "{:?}", String::from_utf8_lossy(&r[..40]));
        assert!(r.ends_with(b"tail"));
        assert!(s.buf.len() <= BUF_MAX + 256 * 1024);
        assert!(s.buf.starts_with(&line), "cut at a line start");
    }

    #[test]
    fn redraw_drops_the_alternate_screen_when_it_was_left() {
        let mut s = Screen::default();
        s.keep(b"\x1b[?1049h");
        s.keep(b"\x1b[?1049l");
        s.keep(&vec![b'y'; BUF_MAX + 300 * 1024]);
        let r = s.replay();
        assert!(r.starts_with(b"y") && !util::contains(&r, b"1049"), "{:?}", String::from_utf8_lossy(&r[..20]));
    }

    #[cfg(unix)]
    #[test]
    fn pty_dir_moves_to_temp_when_long() {
        // same rule and hash as the Mac app: data folder + /pty/ + 18 + .sock must fit in 100 bytes
        assert_eq!(pty_dir_for(Path::new("/tmp/short")), PathBuf::from("/tmp/short/pty"));
        let long = format!("/tmp/{}", "a".repeat(90));
        let d = pty_dir_for(Path::new(&long));
        assert!(d.starts_with(std::env::temp_dir()));
        assert_eq!(d.file_name().unwrap(), "ctxgraph-3bf62f5a"); // FNV-1a 32 of the path, as in Paths.ptyDir
    }
}
