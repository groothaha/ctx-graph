//! Injection: when a target conversation sends a message (UserPromptSubmit), the summaries of its incoming
//! links go into additionalContext — the full summary first, then only changed versions.

use crate::db::{self, RowExt, node, sources_of, title_of};
use crate::error::Res;
use crate::scope::{SCOPE_SOURCE, scope_notice};
use crate::util::{self, clen, cprefix, fmt_local, short_path};
use rusqlite::{Connection, params};
use serde_json::{Map, Value, json};

pub const INJECT_BUDGET: usize = 9_000; // most characters injected at once

const INJECT_HEADER_EN: &str = "[Context graph] In the CtxGraph app, the user linked other conversations so their context flows into this one. \
     Below are their latest summaries. Use them when relevant to the current request; for more detail, \
     read the transcript (jsonl) file shown. Don't repeat this block back to the user.";
const INJECT_HEADER: &str = "[맥락 그래프] 사용자가 CtxGraph 앱에서 다른 대화의 맥락이 이 대화로 들어오도록 연결해 두었습니다. \
     아래는 그 대화의 최신 요약입니다. 지금 요청과 관련 있을 때 활용하고, 더 자세한 원문이 필요하면 \
     표시된 transcript(jsonl) 파일을 읽으세요. 이 블록 자체를 사용자에게 되풀이하지는 마세요.";

fn fmt_time(ts: Option<f64>) -> String {
    match ts {
        Some(t) if t != 0.0 => fmt_local(t, "%m-%d %H:%M"),
        _ => "?".into(),
    }
}

/// Python f-string of an optional value
fn f(v: Option<String>) -> String {
    v.unwrap_or_else(|| "None".into())
}

pub struct Item {
    pub src: String,
    pub title: String,
    pub version: i64,
    pub received: Option<i64>,
    pub block: Option<String>,
    pub src_at: Option<f64>,
    pub mode: &'static str,
}

/// What goes into the next message (no writes): per incoming link, mode = full | delta | same (already
/// received) | none (no summary); and the sources of links that were cut.
pub fn plan_injection(con: &Connection, sid: &str) -> Res<(Vec<Item>, Vec<String>)> {
    let mut prev: Vec<(String, i64)> = db::query(con, "SELECT source, version FROM injections WHERE target=? AND source<>?", params![sid, SCOPE_SOURCE])?
        .into_iter()
        .map(|r| (r.s("source").unwrap_or_default(), r.i("version")))
        .collect();
    let mut items = Vec::new();
    for nid in sources_of(con, sid)? {
        let Some(n) = node(con, &nid)? else { continue };
        let title = title_of(con, &nid, None)?;
        let v = n.i("summary_version");
        let last = prev.iter().position(|(s, _)| *s == nid).map(|i| prev.remove(i).1);
        let src_at = n.f("summary_src_at").filter(|t| *t != 0.0).or_else(|| n.f("summary_at"));
        let mut item = Item { src: nid.clone(), title: title.clone(), version: v, received: last, block: None, src_at, mode: "none" };
        if v == 0 {
            item.mode = "none";
        } else if last == Some(v) {
            item.mode = "same";
        } else {
            let mtime = std::fs::metadata(n.s("transcript_path").unwrap_or_default()).ok().map(|m| util::mtime(&m));
            let delta = n.s("delta").filter(|d| !d.is_empty());
            if let (Some(l), Some(delta)) = (last, delta.as_ref()) {
                if l == v - 1 {
                    item.mode = "delta";
                    item.block = Some(tr!(
                        format!("## «{title}» 업데이트 (요약 v{v}, 마지막 활동 {})\n{delta}", fmt_time(mtime)),
                        format!("## «{title}» update (summary v{v}, last active {})\n{delta}", fmt_time(mtime))
                    ));
                }
            }
            if item.block.is_none() {
                item.mode = "full";
                let cwd = short_path(n.s("cwd").as_deref());
                item.block = Some(
                    tr!(
                        format!("## «{title}»\n- 폴더: {cwd} · 마지막 활동: {} · 요약 v{v}\n", fmt_time(mtime)),
                        format!("## «{title}»\n- folder: {cwd} · last active: {} · summary v{v}\n", fmt_time(mtime))
                    ) + &format!("- transcript: {}\n{}", f(n.s("transcript_path")), f(n.s("summary"))),
                );
            }
        }
        items.push(item);
    }
    Ok((items, prev.into_iter().map(|(s, _)| s).collect()))
}

pub fn compose_injection(con: &Connection, items: &[Item], gone: &[String]) -> Res<Option<String>> {
    let mut blocks: Vec<String> = items.iter().filter_map(|i| i.block.clone()).collect();
    for g in gone {
        // conversations whose incoming link was cut
        let t = title_of(con, g, None)?;
        blocks.push(tr!(
            format!("## «{t}» 연결 해제됨\n이 대화의 맥락은 더 이상 갱신되지 않습니다. 앞서 받은 요약은 오래된 정보일 수 있습니다."),
            format!("## «{t}» unlinked\nThis conversation's context will no longer be updated. The summary received earlier may be out of date.")
        ));
    }
    if blocks.is_empty() {
        return Ok(None);
    }
    let mut body = blocks.join("\n\n");
    if clen(&body) > INJECT_BUDGET {
        body = format!(
            "{}{}",
            cprefix(&body, INJECT_BUDGET),
            tr!("\n…(길어서 잘림 — 필요하면 transcript 를 직접 읽으세요)", "\n…(truncated — read the transcript directly if needed)")
        );
    }
    Ok(Some(format!("{}\n\n{body}", tr!(INJECT_HEADER, INJECT_HEADER_EN))))
}

/// UserPromptSubmit: build the context to inject and record what was injected
pub fn build_injection(con: &Connection, sid: &str) -> Res<Option<String>> {
    let (items, gone) = plan_injection(con, sid)?;
    let now = util::now();
    for i in &items {
        if i.block.is_some() {
            con.execute(
                "INSERT OR REPLACE INTO injections(target, source, version, at, src_at) VALUES(?,?,?,?,?)",
                params![sid, i.src, i.version, now, i.src_at],
            )?;
        }
    }
    for g in &gone {
        con.execute("DELETE FROM injections WHERE target=? AND source=?", params![sid, g])?;
    }
    compose_injection(con, &items, &gone)
}

pub fn preview_injection(con: &Connection, sid: &str) -> Res<Map<String, Value>> {
    let (items, gone) = plan_injection(con, sid)?;
    let parts: Vec<String> = [scope_notice(con, sid, false)?, compose_injection(con, &items, &gone)?].into_iter().flatten().collect();
    let text = (!parts.is_empty()).then(|| parts.join("\n\n"));
    let mut out = Map::new();
    out.insert("chars".into(), json!(text.as_deref().map(clen).unwrap_or(0)));
    out.insert("budget".into(), json!(INJECT_BUDGET));
    out.insert(
        "items".into(),
        Value::Array(
            items
                .iter()
                .map(|i| json!({"src": i.src, "title": i.title, "version": i.version, "received": i.received, "mode": i.mode}))
                .collect(),
        ),
    );
    let gone_titles: Vec<Value> = gone.iter().map(|g| title_of(con, g, None).map(Value::String)).collect::<Res<_>>()?;
    out.insert("gone".into(), Value::Array(gone_titles));
    let mut ordered = Map::new();
    ordered.insert("text".into(), text.map(Value::String).unwrap_or(Value::Null));
    ordered.extend(out);
    Ok(ordered)
}
