//! Small helpers that keep Python's string, byte and time semantics (lengths count characters,
//! `str.strip` whitespace, `bytes.splitlines`, `float(st_mtime)`, local-time formatting).

use crate::paths;
use chrono::{Local, LocalResult, NaiveDateTime, TimeZone};
use memchr::memmem;
use serde_json::Value;
use std::fs::{File, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// `os.stat(p).st_mtime` exactly as CPython computes it (`sec + nsec * 1e-9`), so cached values compare equal
#[cfg(unix)]
pub fn mtime(m: &Metadata) -> f64 {
    use std::os::unix::fs::MetadataExt;
    m.mtime() as f64 + m.mtime_nsec() as f64 * 1e-9
}

#[cfg(not(unix))]
pub fn mtime(m: &Metadata) -> f64 {
    match m.modified() {
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_secs() as f64 + d.subsec_nanos() as f64 * 1e-9,
            Err(e) => -e.duration().as_secs_f64(),
        },
        Err(_) => 0.0,
    }
}

// ── strings (Python semantics) ──

/// `str.isspace` (also what `re` `\s` matches)
pub fn is_space(c: char) -> bool {
    c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)
}

/// `str.strip()`
pub fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

pub fn clen(s: &str) -> usize {
    s.chars().count()
}

/// `s[:n]`
pub fn cprefix(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// `s[-n:]` (n > 0)
pub fn csuffix(s: &str, n: usize) -> &str {
    let len = clen(s);
    if n >= len {
        return s;
    }
    match s.char_indices().nth(len - n) {
        Some((i, _)) => &s[i..],
        None => "",
    }
}

/// `re.sub(r"\s+", " ", s).strip()`, cut to n characters with "…"
pub fn one_line(s: &str, n: usize) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if is_space(c) {
            if !space {
                out.push(' ');
                space = true;
            }
        } else {
            out.push(c);
            space = false;
        }
    }
    let t = out.trim_matches(' ');
    if clen(t) <= n {
        t.to_string()
    } else {
        let mut r = cprefix(t, n.saturating_sub(1)).to_string();
        r.push('…');
        r
    }
}

/// `str.splitlines()`
pub fn str_splitlines(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut it = s.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        let brk = matches!(c, '\n' | '\r' | '\u{b}' | '\u{c}' | '\u{1c}' | '\u{1d}' | '\u{1e}' | '\u{85}' | '\u{2028}' | '\u{2029}');
        if brk {
            out.push(&s[start..i]);
            let mut next = i + c.len_utf8();
            if c == '\r' {
                if let Some(&(j, '\n')) = it.peek() {
                    it.next();
                    next = j + 1;
                }
            }
            start = next;
        }
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// Python `str(x)` for a JSON value (None → "None")
pub fn py_str(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => "None".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => if *b { "True".into() } else { "False".into() },
        Some(Value::Number(n)) => crate::pyjson::number(n),
        Some(other) => crate::pyjson::dumps(other),
    }
}

/// Python truthiness of a JSON value
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

/// A JSON value's string if it is a non-empty string (`x if isinstance(x, str) and x else None`)
pub fn nonempty_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

// ── bytes ──

pub fn find(h: &[u8], n: &[u8], start: usize) -> Option<usize> {
    if start > h.len() {
        return None;
    }
    memmem::find(&h[start..], n).map(|i| i + start)
}

/// Last occurrence that lies entirely inside `h[..end]` (`h.rfind(n, 0, end)`)
pub fn rfind(h: &[u8], n: &[u8], end: usize) -> Option<usize> {
    memmem::rfind(&h[..end.min(h.len())], n)
}

pub fn contains(h: &[u8], n: &[u8]) -> bool {
    memmem::find(h, n).is_some()
}

pub fn count(h: &[u8], n: &[u8]) -> usize {
    memmem::find_iter(h, n).count()
}

/// `bytes.splitlines()`
pub fn splitlines(buf: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < buf.len() {
        let c = buf[i];
        if c == b'\n' || c == b'\r' {
            out.push(&buf[start..i]);
            if c == b'\r' && i + 1 < buf.len() && buf[i + 1] == b'\n' {
                i += 1;
            }
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    if start < buf.len() {
        out.push(&buf[start..]);
    }
    out
}

/// `json.loads(line)` (None when it isn't JSON)
pub fn loads(b: &[u8]) -> Option<Value> {
    serde_json::from_slice(b).ok()
}

/// Bytes from `start` to the end of the file (`f.seek(start); f.read()`)
pub fn read_from(path: &Path, start: u64) -> std::io::Result<Vec<u8>> {
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    Ok(buf)
}

/// At most `len` bytes from `start`
pub fn read_range(path: &Path, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.take(len).read_to_end(&mut buf)?;
    Ok(buf)
}

// ── time ──

/// `datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()` (naive times are local)
pub fn iso_ts(s: &str) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let s = s.replace('Z', "+00:00");
    let micros = |secs: i64, us: u32| (secs * 1_000_000 + us as i64) as f64 / 1e6;
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&s) {
        return Some(micros(dt.timestamp(), dt.timestamp_subsec_micros()));
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M"] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(&s, fmt) {
            let local = Local.from_local_datetime(&ndt).earliest()?;
            return Some(micros(local.timestamp(), local.timestamp_subsec_micros()));
        }
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d") {
        let local = Local.from_local_datetime(&d.and_hms_opt(0, 0, 0)?).earliest()?;
        return Some(local.timestamp() as f64);
    }
    None
}

/// `time.strftime(fmt, time.localtime(ts))`
pub fn fmt_local(ts: f64, fmt: &str) -> String {
    match Local.timestamp_opt(ts.floor() as i64, 0) {
        LocalResult::Single(t) | LocalResult::Ambiguous(t, _) => t.format(fmt).to_string(),
        LocalResult::None => String::new(),
    }
}

/// Seconds since the epoch for a local wall-clock time (`time.mktime`)
pub fn local_ts(ndt: &NaiveDateTime) -> Option<f64> {
    Local.from_local_datetime(ndt).earliest().map(|t| t.timestamp() as f64)
}

pub fn log(msg: &str) {
    if std::fs::create_dir_all(paths::app_dir()).is_err() {
        return;
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(paths::log_path()) {
        let _ = writeln!(f, "{}{}", fmt_local(now(), "%m-%d %H:%M:%S "), msg.trim_end_matches(is_space));
    }
}

// ── paths ──

pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// `~` → home (`Path.expanduser`)
pub fn expanduser(p: &str) -> PathBuf {
    if p == "~" {
        return paths::home();
    }
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        return paths::home().join(rest);
    }
    PathBuf::from(p)
}

/// `~/…` for paths under home
pub fn short_path(p: Option<&str>) -> String {
    let p = match p {
        Some(p) if !p.is_empty() => p,
        _ => return "?".into(),
    };
    let h = path_str(&paths::home());
    let sep = std::path::MAIN_SEPARATOR;
    if p == h {
        return "~".into();
    }
    if let Some(rest) = p.strip_prefix(&h) {
        if rest.starts_with(sep) || rest.starts_with('/') {
            return format!("~{rest}");
        }
    }
    p.to_string()
}

fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `os.path.realpath` (works for paths that don't exist yet)
pub fn realpath(p: &str) -> String {
    let path = Path::new(p);
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let abs = lexical(&abs);
    let mut existing = abs.clone();
    let mut rest = Vec::new();
    loop {
        if let Ok(c) = std::fs::canonicalize(&existing) {
            let mut r = strip_verbatim(c);
            for comp in rest.iter().rev() {
                r.push(comp);
            }
            return path_str(&r);
        }
        match (existing.file_name().map(|n| n.to_os_string()), existing.parent().map(Path::to_path_buf)) {
            (Some(n), Some(parent)) => {
                rest.push(n);
                existing = parent;
            }
            _ => return path_str(&abs),
        }
    }
}

/// `n` random lowercase hex digits for ids (workspace ids, new conversations). Not for secrets: the
/// randomness is the standard library's OS-seeded hasher keys, mixed with the clock and a counter.
pub fn random_hex(n: usize) -> String {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let mut out = String::new();
    while out.len() < n {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(COUNT.fetch_add(1, Ordering::Relaxed));
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out.truncate(n);
    out
}

/// A new conversation id in Claude Code's form (UUID v4)
pub fn uuid4() -> String {
    let h = random_hex(32).into_bytes();
    let mut s = String::from_utf8(h).unwrap_or_default();
    // version 4, variant 10xx
    s.replace_range(12..13, "4");
    let v = u8::from_str_radix(&s[16..17], 16).unwrap_or(0) & 0x3 | 0x8;
    s.replace_range(16..17, &format!("{v:x}"));
    format!("{}-{}-{}-{}-{}", &s[0..8], &s[8..12], &s[12..16], &s[16..20], &s[20..32])
}

/// `shlex.split` (POSIX mode) for one command line: quotes, backslash escapes outside single quotes.
/// None when a quote is left open.
pub fn shell_split(s: &str) -> Option<Vec<String>> {
    let (mut out, mut cur, mut have) = (Vec::new(), String::new(), false);
    let mut it = s.chars();
    while let Some(c) = it.next() {
        match c {
            '\'' => {
                have = true;
                loop {
                    match it.next()? {
                        '\'' => break,
                        x => cur.push(x),
                    }
                }
            }
            '"' => {
                have = true;
                loop {
                    match it.next()? {
                        '"' => break,
                        // inside double quotes a backslash escapes only " and \ (others stay, e.g. C:\x)
                        '\\' => match it.next()? {
                            x @ ('"' | '\\') => cur.push(x),
                            x => {
                                cur.push('\\');
                                cur.push(x);
                            }
                        },
                        x => cur.push(x),
                    }
                }
            }
            '\\' => {
                have = true;
                if let Some(x) = it.next() {
                    cur.push(x);
                }
            }
            c if c.is_whitespace() => {
                if have {
                    out.push(std::mem::take(&mut cur));
                    have = false;
                }
            }
            c => {
                have = true;
                cur.push(c);
            }
        }
    }
    if have {
        out.push(cur);
    }
    Some(out)
}

/// `shlex.quote` on Unix; double quotes on Windows
pub fn shell_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".into();
    }
    if cfg!(windows) {
        // Claude Code runs hook commands with Git Bash on Windows (PowerShell without it): forward slashes
        // survive both, and a bare path (no spaces) also runs in PowerShell
        let s = s.replace('\\', "/");
        return if s.chars().all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c)) { s } else { format!("\"{s}\"") };
    }
    if s.chars().all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c)) {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

#[cfg(unix)]
pub fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(not(unix))]
pub fn is_executable(p: &Path) -> bool {
    p.exists()
}

/// `shutil.which(name, path=path)`
pub fn which(name: &str, path: &std::ffi::OsStr) -> Option<PathBuf> {
    for dir in std::env::split_paths(path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if cfg!(windows) {
            let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
            for ext in exts.split(';').filter(|e| !e.is_empty()) {
                let c = dir.join(format!("{name}{}", ext.to_lowercase()));
                if c.is_file() {
                    return Some(c);
                }
            }
        } else {
            let c = dir.join(name);
            if c.is_file() && is_executable(&c) {
                return Some(c);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_split_matches_shlex() {
        // the same cases checked against Python's shlex.split
        let cases: [(&str, &[&str]); 7] = [
            ("/a/ctxgraph hook", &["/a/ctxgraph", "hook"]),
            ("'/a b/ctxgraph' hook", &["/a b/ctxgraph", "hook"]),
            (r#""C:/Program Files/CtxGraph/ctxgraph.exe" hook"#, &["C:/Program Files/CtxGraph/ctxgraph.exe", "hook"]),
            (r"'C:\Users\a\ctxgraph' hook", &[r"C:\Users\a\ctxgraph", "hook"]),
            (r#""a\"b\\c\d" x"#, &[r#"a"b\c\d"#, "x"]),
            (r"a\ b  ''  c", &["a b", "", "c"]),
            ("'it'\"'\"'s' hook", &["it's", "hook"]),
        ];
        for (input, want) in cases {
            assert_eq!(shell_split(input).unwrap(), want, "{input}");
        }
        assert_eq!(shell_split("'open"), None);
    }

    #[test]
    fn strings() {
        assert_eq!(one_line("  a \n\t b  ", 10), "a b");
        assert_eq!(one_line("abcdef", 4), "abc…");
        assert_eq!(csuffix("héllo", 3), "llo");
        assert_eq!(cprefix("héllo", 2), "hé");
        assert_eq!(splitlines(b"a\r\nb\rc\n"), vec![&b"a"[..], b"b", b"c"]);
        assert_eq!(str_splitlines("a\nb\u{2028}c"), vec!["a", "b", "c"]);
        assert_eq!(shell_quote("/a b/c"), if cfg!(windows) { "\"/a b/c\"" } else { "'/a b/c'" });
        if cfg!(windows) {
            assert_eq!(shell_quote(r"C:\Users\Jane Doe\ctxgraph.exe"), "\"C:/Users/Jane Doe/ctxgraph.exe\"");
            assert_eq!(shell_quote(r"C:\Users\jane\ctxgraph.exe"), "C:/Users/jane/ctxgraph.exe");
        }
    }

    #[test]
    fn iso() {
        assert_eq!(iso_ts("2026-11-13T00:00:00.000Z"), Some(1794528000.0));
        assert_eq!(iso_ts("2026-11-13T00:00:00.123+00:00"), Some(1794528000.123));
        assert_eq!(iso_ts("nope"), None);
    }
}
