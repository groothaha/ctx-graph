//! Reading Claude Code transcripts (jsonl).

use crate::paths;
use crate::util::{self, clen, contains, cprefix, csuffix, loads, one_line, splitlines, strip, truthy};
use serde_json::Value;
use std::path::{Path, PathBuf};

fn msg_content(d: &Value) -> Option<&Value> {
    match d.get("message") {
        Some(Value::Object(m)) => m.get("content"),
        _ => None,
    }
}

fn is_type(b: &Value, t: &str) -> bool {
    b.get("type").and_then(Value::as_str) == Some(t)
}

/// The text of a prompt the person typed, else None (tool results, meta lines, command output)
pub fn human_text(d: &Value) -> Option<String> {
    if !is_type(d, "user") || truthy(d.get("isMeta")) || truthy(d.get("isSidechain")) {
        return None;
    }
    if let Some(Value::Object(origin)) = d.get("origin") {
        match origin.get("kind") {
            None | Some(Value::Null) => {}
            Some(Value::String(k)) if k == "human" => {}
            _ => return None,
        }
    }
    let text = match msg_content(d) {
        Some(Value::Array(blocks)) => {
            if blocks.iter().any(|b| is_type(b, "tool_result")) {
                return None;
            }
            blocks
                .iter()
                .filter(|b| is_type(b, "text"))
                .map(|b| b.get("text").and_then(Value::as_str).unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n")
        }
        Some(Value::String(s)) => s.clone(),
        _ => return None,
    };
    let s = strip(&text);
    if s.is_empty() || s.starts_with('<') {
        return None; // <command-name>, <local-command-caveat> …
    }
    Some(s.to_string())
}

pub fn assistant_texts(d: &Value) -> Vec<String> {
    if !is_type(d, "assistant") || truthy(d.get("isSidechain")) {
        return vec![];
    }
    match msg_content(d) {
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| is_type(b, "text"))
            .filter_map(|b| {
                let t = strip(b.get("text").and_then(Value::as_str).unwrap_or(""));
                (!t.is_empty()).then(|| t.to_string())
            })
            .collect(),
        _ => vec![],
    }
}

/// The JSON record on the line that contains byte `pos` (None for the unfinished last line)
fn line_at(buf: &[u8], pos: usize) -> Option<Value> {
    let start = util::rfind(buf, b"\n", pos).map(|i| i + 1).unwrap_or(0);
    let end = util::find(buf, b"\n", pos)?;
    loads(&buf[start..end])
}

fn last_field(buf: &[u8], marker: &[u8], field: &str) -> Option<String> {
    let mut end = buf.len();
    while let Some(pos) = util::rfind(buf, marker, end) {
        if let Some(d) = line_at(buf, pos) {
            if truthy(Some(&d)) && truthy(d.get(field)) {
                return Some(util::py_str(d.get(field)));
            }
        }
        end = pos;
    }
    None
}

fn first_human_prompt(buf: &[u8], reverse: bool) -> Option<String> {
    const MARKER: &[u8] = b"\"type\":\"user\"";
    let mut pos = if reverse { util::rfind(buf, MARKER, buf.len()) } else { util::find(buf, MARKER, 0) };
    let mut tries = 0;
    while let Some(p) = pos {
        if tries >= 400 {
            break;
        }
        tries += 1;
        if let Some(t) = line_at(buf, p).as_ref().and_then(human_text) {
            return Some(t);
        }
        pos = if reverse { util::rfind(buf, MARKER, p) } else { util::find(buf, MARKER, p + 1) };
    }
    None
}

#[derive(Clone, Debug, Default)]
pub struct Meta {
    pub cwd: Option<String>,
    pub agent_name: Option<String>,
    pub ai_title: Option<String>,
    pub first_prompt: Option<String>,
    pub last_prompt: Option<String>,
    pub n_prompts: i64,
    pub parsed_offset: i64,
}

fn empty(s: &Option<String>) -> bool {
    s.as_deref().is_none_or(str::is_empty)
}

/// Read the whole file (or only what came after the last parse) and update title, first/last prompt, turns
pub fn parse_meta(path: &Path, prev: Option<Meta>) -> std::io::Result<Meta> {
    let mut meta = prev.unwrap_or_default();
    let start = meta.parsed_offset.max(0) as u64;
    let data = util::read_from(path, start)?;
    let cut = memchr::memrchr(b'\n', &data).map(|i| i + 1).unwrap_or(0); // the unfinished last line waits
    let buf = &data[..cut];
    if buf.is_empty() {
        return Ok(meta);
    }
    if empty(&meta.cwd) {
        if let Some(i) = util::find(buf, b"\"cwd\":\"", 0) {
            if let Some(d) = line_at(buf, i) {
                meta.cwd = d.get("cwd").and_then(Value::as_str).map(String::from);
            }
        }
    }
    meta.agent_name = last_field(buf, b"\"type\":\"agent-name\"", "agentName").or(meta.agent_name);
    meta.ai_title = last_field(buf, b"\"type\":\"ai-title\"", "aiTitle").or(meta.ai_title);
    if empty(&meta.first_prompt) {
        meta.first_prompt = first_human_prompt(buf, false);
    }
    meta.last_prompt = first_human_prompt(buf, true).or(meta.last_prompt);
    meta.n_prompts += util::count(buf, b"\"kind\":\"human\"") as i64;
    meta.parsed_offset = start as i64 + cut as i64;
    Ok(meta)
}

/// (U|A, text) after byte `start`, and the end of the last complete line read
pub fn read_messages(path: &Path, start: i64) -> std::io::Result<(Vec<(&'static str, String)>, i64)> {
    let data = util::read_from(path, start.max(0) as u64)?;
    let cut = memchr::memrchr(b'\n', &data).map(|i| i + 1).unwrap_or(0);
    let mut msgs = Vec::new();
    for line in splitlines(&data[..cut]) {
        if contains(line, b"\"type\":\"user\"") && !contains(line, b"\"tool_result\"") {
            if let Some(t) = loads(line).as_ref().and_then(human_text) {
                msgs.push(("U", t));
            }
        } else if contains(line, b"\"type\":\"assistant\"") && contains(line, b"\"type\":\"text\"") {
            if let Some(d) = loads(line) {
                for t in assistant_texts(&d) {
                    msgs.push(("A", t));
                }
            }
        }
    }
    Ok((msgs, start + cut as i64))
}

/// Time of the last record before byte `end` — how far into the conversation a summary reaches
pub fn last_timestamp(path: &Path, end: i64) -> Option<f64> {
    let start = (end - 262_144).max(0);
    let buf = util::read_range(path, start as u64, (end - start).max(0) as u64).ok()?;
    const MARK: &[u8] = b"\"timestamp\":\"";
    for line in splitlines(&buf).into_iter().rev() {
        let Some(i) = util::rfind(line, MARK, line.len()) else { continue };
        let from = i + MARK.len();
        let raw = match util::find(line, b"\"", from) {
            Some(j) => &line[from..j],
            None => &line[from.min(line.len().saturating_sub(1))..line.len().saturating_sub(1)],
        };
        let Ok(s) = std::str::from_utf8(raw) else { continue };
        if let Some(ts) = util::iso_ts(s) {
            return Some(ts);
        }
    }
    None
}

pub fn render_messages(msgs: &[(&str, String)], budget: usize) -> String {
    let clip = |t: &str, n: usize| -> String {
        if clen(t) <= n {
            t.to_string()
        } else {
            format!("{}{}{}", cprefix(t, n / 2), tr!("\n…(중략)…\n", "\n…(trimmed)…\n"), csuffix(t, n / 2))
        }
    };
    let parts: Vec<String> = msgs
        .iter()
        .map(|(r, t)| format!("[{r}] {}", clip(t, if *r == "U" { 2500 } else { 3500 })))
        .collect();
    let lens: Vec<usize> = parts.iter().map(|p| clen(p)).collect();
    if lens.iter().map(|l| l + 2).sum::<usize>() <= budget {
        return parts.join("\n\n");
    }
    let mut used = 0usize;
    let mut head = 0usize;
    for l in lens.iter().take(3) {
        if (used + l) as f64 > budget as f64 * 0.15 {
            break;
        }
        head += 1;
        used += l + 2;
    }
    let mut tail_start = parts.len();
    for i in (head..parts.len()).rev() {
        if used + lens[i] + 2 > budget {
            break;
        }
        tail_start = i;
        used += lens[i] + 2;
    }
    let omitted = tail_start - head;
    let mut all: Vec<String> = parts[..head].to_vec();
    all.push(tr!(format!("… (중간 메시지 {omitted}개 생략) …"), format!("… ({omitted} messages omitted) …")));
    all.extend_from_slice(&parts[tail_start..]);
    all.join("\n\n")
}

fn project_dirs() -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(paths::projects()) else { return vec![] };
    rd.flatten()
        .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().contains("CtxGraph"))
        .map(|e| e.path())
        .collect()
}

pub fn find_transcript(sid: &str) -> Option<PathBuf> {
    let mut best: Option<(f64, PathBuf)> = None;
    for proj in project_dirs() {
        let f = proj.join(format!("{sid}.jsonl"));
        if let Ok(m) = std::fs::metadata(&f) {
            let t = util::mtime(&m);
            if best.as_ref().is_none_or(|(bt, _)| t > *bt) {
                best = Some((t, f));
            }
        }
    }
    best.map(|(_, p)| p)
}

pub fn iter_transcripts() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for proj in project_dirs() {
        let Ok(rd) = std::fs::read_dir(&proj) else { continue };
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().ends_with(".jsonl") {
                out.push(e.path());
            }
        }
    }
    out
}

/// First line of Claude's last answer at the end of the transcript (notification preview)
pub fn last_assistant_line(tp: Option<&str>) -> Option<String> {
    let tp = Path::new(tp.filter(|s| !s.is_empty())?);
    let size = std::fs::metadata(tp).ok()?.len();
    let buf = util::read_from(tp, size.saturating_sub(262_144)).ok()?;
    for raw in splitlines(&buf).into_iter().rev() {
        if !contains(raw, b"\"assistant\"") {
            continue;
        }
        let Some(d) = loads(raw) else { continue };
        let texts = assistant_texts(&d);
        if let Some(last) = texts.last() {
            let line = util::str_splitlines(last).into_iter().find(|x| !strip(x).is_empty()).unwrap_or("");
            let l = line.trim_start_matches(|c| "#*- ".contains(c));
            return Some(one_line(strip(l), 160));
        }
    }
    None
}
