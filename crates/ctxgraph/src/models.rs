//! Model profiles, API keys, launch environments, direct Messages API calls.
//!
//! models table: provider = subscription (Claude login) | openrouter | anthropic (API key) | custom
//! (Anthropic-compatible URL). API keys live in keys.json (0600).

use crate::db::{self, RowExt, setting};
use crate::error::{Error, Res, runtime};
use crate::paths;
use crate::procs::{self, RunErr, claude_bin};
use crate::pyjson;
use crate::util::{self, cprefix, strip};
use crate::VERSION;
use rusqlite::Connection;
use serde_json::{Map, Value, json};
use std::time::Duration;

pub const SUMMARY_MODEL: &str = "haiku";
pub const SUMMARY_TIMEOUT: u64 = 300;
const OPENROUTER_BASE: &str = "https://openrouter.ai/api";

const SUMMARY_SYSTEM_KO: &str = "너는 Claude Code 대화 기록을, 그 대화와 연결된 다른 대화가 이어받을 '맥락 요약'으로 압축하는 요약기다. \
     도구를 쓰지 말고 지정한 태그 형식의 텍스트만 출력한다. 기록에 없는 내용은 지어내지 않는다.";
const SUMMARY_SYSTEM_EN: &str = "You compress a Claude Code conversation transcript into a 'context summary' that other, linked \
     conversations will pick up. Use no tools and output only text in the requested tag format. \
     Never invent anything that isn't in the transcript.";

pub fn summary_system() -> String {
    tr!(SUMMARY_SYSTEM_KO, SUMMARY_SYSTEM_EN)
}

pub fn model_row(con: &Connection, mid: Option<&str>) -> Res<db::Row> {
    if let Some(mid) = mid.filter(|m| !m.is_empty()) {
        if let Some(r) = db::query_one(con, "SELECT * FROM models WHERE id=?", [mid])? {
            return Ok(r);
        }
    }
    db::query_one(con, "SELECT * FROM models WHERE id='claude'", [])?.ok_or_else(|| Error::Exit("model 'claude' missing".into()))
}

pub fn load_keys() -> Map<String, Value> {
    match std::fs::read(paths::keys_path()).ok().and_then(|b| util::loads(&b)) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

pub fn save_keys(keys: &Map<String, Value>) -> Res<()> {
    std::fs::create_dir_all(paths::app_dir())?;
    let path = paths::keys_path();
    let tmp = path.with_extension("tmp");
    let text = pyjson::dumps_ascii(&Value::Object(keys.clone()));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        use std::io::Write;
        o.open(&tmp)?.write_all(text.as_bytes())?;
    }
    std::fs::rename(&tmp, &path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn key_of(keys: &Map<String, Value>, k: &str) -> String {
    keys.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// API-key profile → (base_url, key, auth headers). Runtime error when the key is missing.
pub fn endpoint(con: &Connection, m: &db::Row) -> Res<(String, String, Vec<(String, String)>)> {
    let keys = load_keys();
    let prov = m.s("provider").unwrap_or_default();
    let (key, base, headers) = match prov.as_str() {
        "openrouter" => {
            let key = key_of(&keys, "openrouter");
            let h = vec![("authorization".into(), format!("Bearer {key}"))];
            (key, OPENROUTER_BASE.to_string(), h)
        }
        "anthropic" => {
            let key = key_of(&keys, "anthropic");
            let h = vec![("x-api-key".into(), key.clone())];
            (key, "https://api.anthropic.com".to_string(), h)
        }
        "custom" => {
            let key = key_of(&keys, "custom");
            let raw = m.s("base_url").filter(|s| !s.is_empty()).map(Ok).unwrap_or_else(|| setting(con, "custom_base_url"))?;
            let base = raw.trim_end_matches('/').to_string();
            if base.is_empty() {
                return runtime(tr!("사용자 지정 엔드포인트 URL 이 비어 있음 (설정 → API 키)", "Custom endpoint URL is empty (Settings → API Keys)"));
            }
            let h = vec![("authorization".into(), format!("Bearer {key}")), ("x-api-key".into(), key.clone())];
            (key, base, h)
        }
        _ => return runtime(tr!(format!("API 방식이 아닌 프로필: {prov}"), format!("Not an API profile: {prov}"))),
    };
    if key.is_empty() {
        let (ko, en) = match prov.as_str() {
            "openrouter" => ("OpenRouter", "OpenRouter"),
            "anthropic" => ("Anthropic", "Anthropic"),
            _ => ("사용자 지정", "custom"),
        };
        return runtime(tr!(format!("{ko} API 키가 없음 (설정 → API 키)"), format!("No {en} API key (Settings → API Keys)")));
    }
    Ok((base, key, headers))
}

/// env and arguments to start Claude Code with this model in an app terminal (same scheme as orc)
pub fn launch_env(con: &Connection, mid: Option<&str>) -> Res<Map<String, Value>> {
    let m = model_row(con, mid)?;
    let prov = m.s("provider").unwrap_or_default();
    let (id, name) = (m.get("id").cloned().unwrap_or(Value::Null), m.get("name").cloned().unwrap_or(Value::Null));
    if prov == "subscription" {
        let args = match m.s("model").filter(|s| !s.is_empty()) {
            Some(model) => json!(["--model", model]),
            None => json!([]),
        };
        let mut out = Map::new();
        out.insert("id".into(), id);
        out.insert("name".into(), name);
        out.insert("env".into(), json!({}));
        out.insert("args".into(), args);
        return Ok(out);
    }
    let (base, key, _) = endpoint(con, &m)?;
    let Some(main) = m.s("model").filter(|s| !s.is_empty()) else {
        let n = m.s("name").unwrap_or_default();
        return runtime(tr!(format!("프로필 {n} 에 모델 이름이 없음"), format!("Profile {n} has no model name")));
    };
    let or_small = if prov == "openrouter" { setting(con, "or_small")? } else { String::new() };
    let small = m.s("small_model").filter(|s| !s.is_empty()).or(Some(or_small).filter(|s| !s.is_empty())).unwrap_or_else(|| main.clone());
    let mut env = Map::new();
    let mut put = |k: &str, v: &str| {
        env.insert(k.into(), Value::String(v.into()));
    };
    if prov == "anthropic" {
        put("ANTHROPIC_API_KEY", &key);
        put("ANTHROPIC_MODEL", &main);
        put("ANTHROPIC_DEFAULT_HAIKU_MODEL", &small);
        put("CLAUDE_CODE_SUBAGENT_MODEL", &small);
    } else {
        put("ANTHROPIC_BASE_URL", &base);
        put("ANTHROPIC_AUTH_TOKEN", &key);
        put("ANTHROPIC_API_KEY", "");
        put("ANTHROPIC_MODEL", &main);
        put("ANTHROPIC_DEFAULT_OPUS_MODEL", &main);
        put("ANTHROPIC_DEFAULT_SONNET_MODEL", &main);
        put("ANTHROPIC_DEFAULT_HAIKU_MODEL", &small);
        put("CLAUDE_CODE_SUBAGENT_MODEL", &small);
        put("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
        // non-Anthropic models reject per-turn effort with 400 (orc 10/24)
        put("CLAUDE_CODE_MODEL_CAPABILITIES", "-per_turn_effort");
        put("API_TIMEOUT_MS", "600000");
        let vision = setting(con, "or_vision")?;
        if prov == "openrouter" && !vision.is_empty() {
            put("CLAUDE_CODE_EXTRA_BODY", &pyjson::dumps_ascii(&json!({"models": [vision]})));
        }
    }
    let mut out = Map::new();
    out.insert("id".into(), id);
    out.insert("name".into(), name);
    out.insert("env".into(), Value::Object(env));
    out.insert("args".into(), json!([]));
    Ok(out)
}

/// Call the Anthropic Messages format directly (OpenRouter·Anthropic·compatible endpoints)
pub fn http_messages(con: &Connection, m: &db::Row, system: &str, prompt: &str, max_tokens: i64, timeout: u64) -> Res<String> {
    let (base, _, auth) = endpoint(con, m)?;
    let name = m.s("name").unwrap_or_default();
    let body = pyjson::dumps_ascii(&json!({
        "model": m.get("model").cloned().unwrap_or(Value::Null), "max_tokens": max_tokens, "system": system,
        "messages": [{"role": "user", "content": prompt}]
    }));
    let mut req = minreq::post(format!("{base}/v1/messages"))
        .with_header("content-type", "application/json")
        .with_header("anthropic-version", "2023-06-01")
        .with_header("user-agent", format!("CtxGraph/{VERSION}"))
        .with_body(body)
        .with_timeout(timeout);
    for (k, v) in auth {
        req = req.with_header(k, v);
    }
    let r = match req.send() {
        Ok(r) => r,
        Err(e) => return runtime(tr!(format!("{name} 연결 실패: {e}"), format!("{name} connection failed: {e}"))),
    };
    let text_body = String::from_utf8_lossy(r.as_bytes()).into_owned();
    if !(200..300).contains(&r.status_code) {
        return runtime(format!("{name} HTTP {}: {}", r.status_code, cprefix(&text_body, 300)));
    }
    let d: Value = serde_json::from_str(&text_body).map_err(|e| Error::Runtime(e.to_string()))?;
    let text: String = d
        .get("content")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .map(|b| b.get("text").and_then(Value::as_str).unwrap_or(""))
                .collect()
        })
        .unwrap_or_default();
    if text.is_empty() {
        let stop = d.get("stop_reason");
        let why = if stop.and_then(Value::as_str) == Some("max_tokens") {
            tr!("추론에 토큰을 다 씀", "used all tokens on reasoning")
        } else {
            tr!("텍스트 없음", "no text")
        };
        return runtime(format!("{} ({why}, stop_reason={})", tr!(format!("{name} 빈 응답"), format!("{name} empty response")), util::py_str(stop)));
    }
    Ok(text)
}

pub fn call_model(prompt: &str, con: &Connection) -> Res<String> {
    let m = model_row(con, Some(&setting(con, "summary_model")?))?;
    if m.s("provider").as_deref() != Some("subscription") {
        return http_messages(con, &m, &summary_system(), prompt, 12000, 240);
    }
    let Some(claude) = claude_bin() else {
        return runtime(tr!("claude 실행 파일을 찾지 못함", "claude executable not found"));
    };
    std::fs::create_dir_all(paths::work_dir())?;
    let model = m.s("model").filter(|s| !s.is_empty()).unwrap_or_else(|| SUMMARY_MODEL.into());
    let argv: Vec<String> = [
        claude.as_str(), "-p", "--model", &model, "--no-session-persistence", "--setting-sources", "project",
        "--tools", "", "--system-prompt", &summary_system(),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    match procs::run(&argv, Some(prompt), Duration::from_secs(SUMMARY_TIMEOUT), Some(&paths::work_dir())) {
        Ok(r) if r.code == 0 => Ok(r.stdout),
        Ok(r) => {
            let msg = if r.stderr.is_empty() { &r.stdout } else { &r.stderr };
            runtime(format!("{}({}): {}", tr!("claude -p 실패", "claude -p failed"), r.code, cprefix(strip(msg), 300)))
        }
        Err(RunErr::Timeout(t)) => runtime(format!("Command '{}' timed out after {} seconds", argv[..3].join(" "), t.as_secs())),
        Err(RunErr::Io(e)) => Err(e.into()),
    }
}

/// orc's `typeset -gA OR_MODELS=( alias slug … )` → openrouter profiles
pub fn import_orc(con: &Connection) -> Res<i64> {
    let Ok(text) = std::fs::read_to_string(paths::orc_path()) else { return Ok(0) };
    let re = regex::Regex::new(r"(?s)OR_MODELS=\((.*?)\)").expect("regex");
    let Some(m) = re.captures(&text) else { return Ok(0) };
    let mut n = 0;
    for (i, line) in util::str_splitlines(&m[1]).into_iter().enumerate() {
        let parts: Vec<&str> = line.split('#').next().unwrap_or("").split(util::is_space).filter(|s| !s.is_empty()).collect();
        if parts.len() != 2 {
            continue;
        }
        let (alias, slug) = (parts[0], parts[1]);
        let short = slug.rsplit('/').next().unwrap_or(slug);
        con.execute(
            "INSERT OR REPLACE INTO models(id, name, provider, model, small_model, base_url, sort) VALUES(?,?,?,?,?,?,?)",
            rusqlite::params![format!("or:{alias}"), format!("{alias} · {short}"), "openrouter", slug, None::<String>, None::<String>, 50 + i as i64],
        )?;
        n += 1;
    }
    Ok(n)
}
