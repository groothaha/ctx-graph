//! Command line (same commands and output as bin/ctxgraph.py).

use crate::db::{self, DEFAULT_SPACE, RowExt, node, setting, sources_of, targets_of, title_of};
use crate::error::{Error, Res, exit};
use crate::hook::{add_term_event, handle_hook};
use crate::inject::preview_injection;
use crate::install::{claude_settings_path, hooks_status, install_hooks, uninstall_hooks};
use crate::models::{http_messages, import_orc, launch_env, load_keys, model_row, save_keys};
use crate::paths;
use crate::pyjson::{dumps, dumps_indent};
use crate::scan::{scan, scan_if_needed};
use crate::scope::{sandbox_key, sandbox_profile, sandbox_scope, scope_key, write_scope};
use crate::sleep::sleep_candidates;
use crate::summary::{spawn_summarize, summarize, summarize_job, usage};
use crate::transcript::{find_transcript, parse_meta};
use crate::util::{self, cprefix, log, one_line};
use crate::agents::scan_agents;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

const USAGE: &str = r#"CtxGraph — Claude Code 대화를 노드로, 선을 '맥락 공유'로 다루는 그래프의 백엔드.

서버 없음. CtxGraph 앱과 Claude Code 훅이 SQLite 파일 하나(graph.sqlite)를 같이 쓴다.

  연결은 방향이 있다. S → T 는 'S 의 맥락이 T 로 들어간다'. 양쪽 모두 있으면 서로 공유.
  - 나가는 연결이 있는 S 의 한 턴이 끝나면(Stop 훅) S 요약 작업을 예약한다. 작업은 S 가
    잠잠해지고 쿨다운이 지나면 Haiku(claude -p)로 요약을 갱신한다 (이전 요약 + 새로 진행된 부분).
  - T 에서 메시지를 보낼 때(UserPromptSubmit 훅) 들어오는 연결의 S 요약을 additionalContext 로 넣는다.
    처음엔 전체 요약, 그 뒤엔 바뀐 버전만 (한 버전 차이면 변경점, 그 이상이면 전체).
  - 재개·압축(SessionStart resume/compact) 때는 다시 전체 요약부터 넣는다.

명령
  hook                         훅 진입점 (stdin JSON, 실패해도 항상 exit 0)
  hooks-status [--settings P]  Claude Code 훅·/ctx 스킬 설치 상태 (JSON)
  preview <sid|current>        다음 메시지에 들어갈 맥락 미리보기 (JSON, 기록 안 함)
  usage                        요약 횟수 (오늘·7일·30일, 실패, 모델별 — JSON)
  install-hooks [--settings P] [--no-skill]   훅을 ~/.claude/settings.json 에 넣기 (백업 후, 있으면 경로만 고침)
  uninstall-hooks [--settings P]              우리 훅만 빼기 (백업 후). 스킬은 우리가 만든 것만 지움
  init                         스키마 생성
  scan [--json] [--q 검색어] [--limit N]   대화 목록 캐시 갱신
  agents <sid>                       그 대화가 부른 서브에이전트 (JSON, 그래프에 있는 대화만)
  add <sid|current> [--x X --y Y]
  remove <sid|current>
  link <a> <b> [--both]        a → b (a 의 맥락을 b 에 넣음). --both 면 양방향
  unlink <a> <b> [--both]      a → b 끊기. --both 면 양쪽 다
                               (a·b: 세션 ID, ID 앞부분, 'current', 또는 제목 검색어)
  status [sid|current]
  links                        모든 화살표와, 받는 쪽이 보내는 쪽의 최신 요약을 받았는지
  summarize <sid> [--force]
  summarize-job <sid>          (내부용) 쿨다운·잠잠해질 때까지 기다렸다 요약
  models                       모델 프로필 목록 (JSON)
  launch-env <model_id>        그 모델로 Claude Code 를 띄울 env·인자 (JSON, 앱 터미널용)
  sleep-candidates --hours H <sid>…   그중 오래 쉬어서 잠재워도 되는 대화 (JSON, 앱의 자동 잠재우기용)
  import-orc [--key]           ~/.config/openrouter/or.zsh 의 OR_MODELS 별칭을 프로필로 가져오기
                               (--key: ~/.config/openrouter/key 도 keys.json 으로 복사)
  test-model <model_id>        짧은 요청으로 모델·키 확인
  notify [메시지]              앱 터미널 안에서: 이 탭에 알림 (파란 테두리·macOS 알림). 예: 학습 끝나면 ctxgraph notify 끝
  spaces                       작업 공간 목록 (JSON)
  places                       파일 위치 목록 (JSON)
  scope <sid> [--all | 위치ID…] 이 대화의 수정 범위 보기/바꾸기 (--all = 제한 없음)

작업 폴더(정리용): 대화마다 '고른 위치 안에서만 파일을 만들고 고친다' 로 정할 수 있다 (nodes.write_limited + node_places).
  - UserPromptSubmit 에서 작업 폴더가 바뀌었으면 Claude 에게 한 번 알려 준다 (새 파일은 그 안에).
  - PreToolUse 훅이 Edit·Write 같은 파일 도구가 폴더 밖을 고치려 하면 막고 '폴더 안에 만들라' 고 돌려보낸다.
    ~/.claude(메모리·계획)와 임시 폴더는 정리 대상이 아니라 늘 허용.
  - 셸 명령은 기본으로 막지 않는다. 엄격 모드(nodes.write_strict)를 켠 대화만 앱 터미널에서 sandbox-exec 로 감싼다 (macOS).

모델 프로필(models 테이블): provider = subscription(Claude 구독) | openrouter | anthropic(API 키) | custom(Anthropic 호환 URL).
API 키는 keys.json (0600) 에 둔다. 요약 모델은 settings.summary_model, 새 대화 기본은 settings.default_model.
"#;

pub fn main(argv: Vec<String>) -> i32 {
    match run(argv) {
        Ok(code) => code,
        Err(Error::Exit(m)) => {
            eprintln!("{m}");
            1
        }
        Err(e) => {
            eprintln!("ctxgraph: {e}");
            1
        }
    }
}

fn opt<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).map(String::as_str)
}

fn need<'a>(args: &'a [String], flag: &str) -> Res<Option<&'a str>> {
    if !args.iter().any(|a| a == flag) {
        return Ok(None);
    }
    opt(args, flag).map(Some).ok_or_else(|| Error::Exit(format!("{flag}: value missing")))
}

fn num(s: &str) -> Res<f64> {
    s.trim().parse::<f64>().map_err(|_| Error::Exit(format!("could not convert string to float: '{s}'")))
}

fn first<'a>(args: &'a [String], usage: &str) -> Res<&'a str> {
    args.first().map(String::as_str).ok_or_else(|| Error::Exit(format!("{}: {usage}", tr!("사용법", "usage"))))
}

fn run(argv: Vec<String>) -> Res<i32> {
    let Some((cmd, args)) = argv.split_first() else {
        println!("{USAGE}");
        return Ok(0);
    };
    let cmd = cmd.as_str();
    let args: &[String] = args;
    match cmd {
        // terminal holders: before anything opens the database (the holder forks first)
        "pty" => return Ok(crate::pty::cli(args)),
        "hook" => {
            if let Err(e) = handle_hook() {
                log(&format!("hook error: {e:?}")); // a hook never blocks the conversation
            }
            return Ok(0);
        }
        "hooks-status" | "install-hooks" | "uninstall-hooks" => {
            let path = claude_settings_path(args);
            match cmd {
                "install-hooks" => println!("{}", install_hooks(&path, !args.iter().any(|a| a == "--no-skill"))),
                "uninstall-hooks" => println!("{}", uninstall_hooks(&path)),
                _ => println!("{}", dumps(&Value::Object(hooks_status(&path)))),
            }
            return Ok(0);
        }
        "sleep-candidates" => {
            let (mut hours, mut sids) = (None, Vec::new());
            let mut it = args.iter();
            while let Some(a) = it.next() {
                if a == "--hours" {
                    hours = it.next().cloned();
                } else {
                    sids.push(a.clone());
                }
            }
            let h = hours.and_then(|h| h.trim().parse::<f64>().ok()).unwrap_or(0.0);
            if h <= 0.0 || h.is_nan() {
                eprintln!("usage: ctxgraph sleep-candidates --hours H <sid>…");
                return Ok(2);
            }
            println!("{}", dumps(&sleep_candidates(&sids, h, None)));
            return Ok(0);
        }
        _ => {}
    }
    let con = match db::connect(true) {
        Err(Error::NewerSchema(v)) => {
            eprintln!("{}", db::newer_schema_message(v));
            return Ok(3);
        }
        Err(e) => return Err(e),
        Ok(c) => c.ok_or_else(|| Error::Exit("graph.sqlite".into()))?,
    };
    match cmd {
        "init" => Ok(0),
        "scan" => cmd_scan(&con, args),
        "agents" => {
            let Some(prefix) = args.first() else {
                eprintln!("usage: ctxgraph agents <sid>");
                return Ok(2);
            };
            scan_agents(&con)?;
            let rows = db::query(&con, "SELECT * FROM agents WHERE session_id LIKE ? ORDER BY started_at, agent_id", [format!("{prefix}%")])?;
            let list: Vec<Value> = rows
                .into_iter()
                .map(|mut r| {
                    r.shift_remove("prompt");
                    r.shift_remove("report");
                    Value::Object(r)
                })
                .collect();
            println!("{}", dumps_indent(&Value::Array(list), 1));
            Ok(0)
        }
        "add" => {
            let key = first(args, "add <sid|current>")?;
            scan_if_needed(&con)?;
            let sid = resolve(&con, key, true)?;
            let x = need(args, "--x")?.map(num).transpose()?;
            let y = need(args, "--y")?.map(num).transpose()?;
            let added = add_node(&con, &sid, x, y)?;
            let what = if added { tr!("추가함", "added") } else { tr!("이미 있음", "already there") };
            println!("{what}: «{}» ({})", title_of(&con, &sid, None)?, cprefix(&sid, 8));
            Ok(0)
        }
        "remove" => {
            let sid = resolve(&con, first(args, "remove <sid|current>")?, false)?;
            con.execute("DELETE FROM links WHERE src=? OR dst=?", params![sid, sid])?;
            con.execute("DELETE FROM injections WHERE target=? OR source=?", params![sid, sid])?;
            con.execute("DELETE FROM placements WHERE session_id=?", [&sid])?;
            con.execute("DELETE FROM nodes WHERE session_id=?", [&sid])?;
            println!("{}: {}", tr!("그래프에서 뺌", "removed from graph"), cprefix(&sid, 8));
            Ok(0)
        }
        "link" | "unlink" => {
            let both = args.iter().any(|a| a == "--both");
            let pos: Vec<&String> = args.iter().filter(|a| *a != "--both").collect();
            if pos.len() != 2 {
                return exit(format!("{}: {cmd} <a> <b> [--both]", tr!("사용법", "usage")));
            }
            scan_if_needed(&con)?;
            let (a, b) = (resolve(&con, pos[0], true)?, resolve(&con, pos[1], true)?);
            if cmd == "link" {
                let new = link(&con, &a, &b, both)?;
                let what = if new { tr!("연결함", "linked") } else { tr!("이미 연결돼 있음", "already linked") };
                println!("{what}: {}", arrow(&con, &a, &b)?);
            } else {
                let mut n = con.execute("DELETE FROM links WHERE src=? AND dst=?", params![a, b])?;
                if both {
                    n += con.execute("DELETE FROM links WHERE src=? AND dst=?", params![b, a])?;
                }
                let what = if n > 0 { tr!("끊음", "unlinked") } else { tr!("그 방향으로 연결돼 있지 않았음", "wasn't linked in that direction") };
                println!("{what}{}{}", tr!(" → 지금: ", " → now: "), arrow(&con, &a, &b)?);
            }
            Ok(0)
        }
        "preview" => {
            let sid = resolve(&con, args.first().map(String::as_str).unwrap_or("current"), true)?;
            println!("{}", dumps(&Value::Object(preview_injection(&con, &sid)?)));
            Ok(0)
        }
        "usage" => {
            println!("{}", dumps(&Value::Object(usage(&con)?)));
            Ok(0)
        }
        "status" => {
            let sid = resolve(&con, args.first().map(String::as_str).unwrap_or("current"), true)?;
            print_status(&con, &sid)?;
            Ok(0)
        }
        "links" => {
            print_links(&con)?;
            Ok(0)
        }
        "summarize" => {
            let sid = resolve(&con, first(args, "summarize <sid>")?, false)?;
            let ok = summarize(&con, &sid, args.iter().any(|a| a == "--force"))?;
            let n = node(&con, &sid)?.unwrap_or_default();
            let tail = if ok {
                String::new()
            } else {
                format!("{}{})", tr!(" (변경 없음/실패: ", " (unchanged/failed: "), n.s("summary_error").filter(|e| !e.is_empty()).unwrap_or_else(|| "-".into()))
            };
            println!("v{}{tail}", n.i("summary_version"));
            Ok(0)
        }
        "summarize-job" => {
            summarize_job(first(args, "summarize-job <sid>")?)?;
            Ok(0)
        }
        "models" => {
            let rows = db::query(&con, "SELECT * FROM models ORDER BY sort, name", [])?;
            let settings: serde_json::Map<String, Value> = db::query(&con, "SELECT key, value FROM settings", [])?
                .into_iter()
                .map(|r| (r.s("key").unwrap_or_default(), r.get("value").cloned().unwrap_or(Value::Null)))
                .collect();
            let keys: serde_json::Map<String, Value> = load_keys().into_iter().map(|(k, v)| (k, json!(util::truthy(Some(&v))))).collect();
            let out = json!({"models": rows, "settings": settings, "keys": keys});
            println!("{}", dumps_indent(&out, 1));
            Ok(0)
        }
        "launch-env" => cmd_launch_env(&con, args),
        "notify" => {
            let Some(tab) = paths::env_nonempty("CTXGRAPH_TAB") else {
                return exit(tr!(
                    "CtxGraph 앱 터미널 안에서만 쓸 수 있어요 (CTXGRAPH_TAB 없음)",
                    "Only works inside a CtxGraph app terminal (CTXGRAPH_TAB not set)"
                ));
            };
            let msg = Some(one_line(&args.join(" "), 200)).filter(|m| !m.is_empty()).unwrap_or_else(|| tr!("알림", "Alert"));
            add_term_event(&con, &tab, "notify", Some(&msg))?;
            println!("{}", tr!("알림 보냄", "alert sent"));
            Ok(0)
        }
        "spaces" => {
            let cur = current_space(&con)?;
            let rows = db::query(
                &con,
                "SELECT s.id, s.name, s.sort, (SELECT COUNT(*) FROM placements p WHERE p.space=s.id) AS nodes \
                 FROM spaces s ORDER BY s.sort, s.created_at",
                [],
            )?;
            let list: Vec<Value> = rows
                .into_iter()
                .map(|mut r| {
                    let is_cur = r.s("id").as_deref() == Some(cur.as_str());
                    r.insert("current".into(), json!(is_cur));
                    Value::Object(r)
                })
                .collect();
            println!("{}", dumps_indent(&Value::Array(list), 1));
            Ok(0)
        }
        "places" => {
            let rows = db::query(&con, "SELECT * FROM places ORDER BY sort, id", [])?;
            println!("{}", dumps_indent(&json!(rows), 1));
            Ok(0)
        }
        "scope" => cmd_scope(&con, args),
        "import-orc" => {
            let n = import_orc(&con)?;
            let mut msg = tr!(format!("orc 별칭 {n}개 가져옴"), format!("imported {n} orc aliases"));
            if args.iter().any(|a| a == "--key") {
                let kp = paths::orc_key_path();
                if kp.is_file() {
                    let mut keys = load_keys();
                    keys.insert("openrouter".into(), json!(util::strip(&std::fs::read_to_string(&kp)?)));
                    save_keys(&keys)?;
                    msg += &tr!(" · OpenRouter 키 복사함", " · copied the OpenRouter key");
                } else {
                    msg += &format!("{} ({})", tr!(" · 키 파일 없음", " · no key file"), util::path_str(&kp));
                }
            }
            println!("{msg}");
            Ok(0)
        }
        "test-model" => {
            let m = model_row(&con, args.first().map(String::as_str))?;
            let t0 = util::now();
            let r = if m.s("provider").as_deref() == Some("subscription") {
                Ok(tr!("구독 모델은 Claude Code 로그인으로 동작 (시험 생략)", "subscription models use the Claude Code login (test skipped)"))
            } else {
                http_messages(&con, &m, "Reply briefly.", "Reply with exactly one word: pong", 1500, 90)
            };
            match r {
                Ok(out) => {
                    println!("OK ({:.1}s): {}", util::now() - t0, one_line(&out, 80));
                    Ok(0)
                }
                Err(Error::Runtime(e)) => {
                    println!("{}: {e}", tr!("실패", "Failed"));
                    Ok(2)
                }
                Err(e) => Err(e),
            }
        }
        _ => exit(format!("{}: {cmd}", tr!("알 수 없는 명령", "Unknown command"))),
    }
}

fn cmd_scan(con: &Connection, args: &[String]) -> Res<i32> {
    let changed = scan(con)?;
    if args.iter().any(|a| a == "--json") {
        let q = need(args, "--q")?;
        let limit: i64 = match need(args, "--limit")? {
            Some(l) => l.trim().parse().map_err(|_| Error::Exit(format!("invalid literal for int() with base 10: '{l}'")))?,
            None => 50,
        };
        let mut sql = String::from("SELECT * FROM sessions");
        let mut params: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(q) = q.filter(|q| !q.is_empty()) {
            sql += " WHERE agent_name LIKE ? OR ai_title LIKE ? OR first_prompt LIKE ? OR session_id LIKE ? \
                    OR session_id IN (SELECT session_id FROM labels WHERE label LIKE ?)";
            for p in [format!("%{q}%"), format!("%{q}%"), format!("%{q}%"), format!("{q}%"), format!("%{q}%")] {
                params.push(p.into());
            }
        }
        sql += " ORDER BY mtime DESC LIMIT ?";
        params.push(limit.into());
        let rows = db::query(con, &sql, rusqlite::params_from_iter(params))?;
        let mut list = Vec::new();
        for r in rows {
            let sid = r.s("session_id").unwrap_or_default();
            list.push(json!({
                "session_id": sid, "title": title_of(con, &sid, None)?, "cwd": r.get("cwd").cloned().unwrap_or(Value::Null),
                "mtime": r.get("mtime").cloned().unwrap_or(Value::Null), "live": r.get("live_status").cloned().unwrap_or(Value::Null)
            }));
        }
        println!("{}", dumps_indent(&Value::Array(list), 1));
    } else {
        let total: i64 = con.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?;
        println!("{}", tr!(format!("대화 {total}개 (갱신 {changed}개)"), format!("{total} conversations ({changed} updated)")));
    }
    Ok(0)
}

/// What `launch-env` prints: env and args for Claude Code with this model profile, and with a session
/// its sandbox key ("scope") and, in strict mode on macOS, the sandbox-exec wrapper ("wrap").
/// Err(Error::Runtime(msg)) when the model can't start (no key and the like).
pub fn launch_spec(con: &Connection, model: Option<&str>, sid: Option<&str>) -> Res<serde_json::Map<String, Value>> {
    let mut out = launch_env(con, model)?;
    if let Some(sid) = sid {
        let scope = sandbox_scope(con, sid)?;
        out.insert("scope".into(), json!(sandbox_key(&scope)));
        if let Some(scope) = scope.filter(|_| cfg!(target_os = "macos")) {
            // strict mode: wrap Claude in sandbox-exec so shell commands are limited too
            let d = paths::app_dir().join("sandbox");
            std::fs::create_dir_all(&d)?;
            let prof = d.join(format!("{sid}.sb"));
            std::fs::write(&prof, sandbox_profile(&scope))?;
            out.insert("wrap".into(), json!(["/usr/bin/sandbox-exec", "-f", util::path_str(&prof)]));
        }
    }
    Ok(out)
}

fn cmd_launch_env(con: &Connection, args: &[String]) -> Res<i32> {
    let pos: Vec<&String> = args
        .iter()
        .enumerate()
        .filter(|(i, x)| *x != "--session" && (*i == 0 || args[i - 1] != "--session"))
        .map(|(_, x)| x)
        .collect();
    let sid = if args.iter().any(|a| a == "--session") { Some(need(args, "--session")?.unwrap_or_default().to_string()) } else { None };
    match launch_spec(con, pos.first().map(|s| s.as_str()), sid.as_deref()) {
        Ok(out) => {
            println!("{}", dumps(&Value::Object(out)));
            Ok(0)
        }
        Err(Error::Runtime(e)) => {
            println!("{}", dumps(&json!({"error": e})));
            Ok(2)
        }
        Err(e) => Err(e),
    }
}

fn cmd_scope(con: &Connection, args: &[String]) -> Res<i32> {
    let key = args.first().ok_or_else(|| {
        Error::Exit(format!("{}{}", tr!("사용법", "usage"), tr!(": scope <sid|current> [--all | 위치ID…]", ": scope <sid|current> [--all | placeID…]")))
    })?;
    let sid = resolve(con, key, false)?;
    let rest = &args[1..];
    if rest.len() == 1 && rest[0] == "--all" {
        con.execute("UPDATE nodes SET write_limited=0 WHERE session_id=?", [&sid])?;
    } else if !rest.is_empty() {
        let ids: Vec<i64> = rest
            .iter()
            .map(|x| x.trim().parse::<i64>().map_err(|_| Error::Exit(format!("invalid literal for int() with base 10: '{x}'"))))
            .collect::<Res<_>>()?;
        con.execute_batch("BEGIN IMMEDIATE")?;
        let r = (|| -> Res<()> {
            con.execute("DELETE FROM node_places WHERE session_id=?", [&sid])?;
            for i in &ids {
                con.execute("INSERT OR IGNORE INTO node_places(session_id, place_id) VALUES(?,?)", params![sid, i])?;
            }
            con.execute("UPDATE nodes SET write_limited=1 WHERE session_id=?", [&sid])?;
            con.execute_batch("COMMIT")?;
            Ok(())
        })();
        if r.is_err() {
            let _ = con.execute_batch("ROLLBACK");
            r?;
        }
    }
    let scope = write_scope(con, &sid)?;
    let title = title_of(con, &sid, None)?;
    match &scope {
        None => println!("«{title}»: {}", tr!("제한 없음", "no restriction")),
        Some(places) => {
            println!("«{title}»: {} ({})", tr!("이 안에서만 수정", "edits only inside"), scope_key(&scope));
            for (_, name, p) in places {
                println!("  - {name}: {p}");
            }
            if places.is_empty() {
                println!("{}", tr!("  (위치 없음 — 어떤 파일도 못 고침)", "  (no places — can't edit any file)"));
            }
        }
    }
    Ok(0)
}

fn is_hex_dash_36(s: &str) -> bool {
    s.len() == 36 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-')
}

fn is_hex_prefix(s: &str) -> bool {
    s.len() >= 4 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Session id · id prefix · 'current' · title search → session id. Ambiguous: show candidates and stop.
fn resolve(con: &Connection, key: &str, allow_sessions: bool) -> Res<String> {
    if key == "current" {
        return paths::env_nonempty("CLAUDE_CODE_SESSION_ID").ok_or_else(|| {
            Error::Exit(tr!(
                "CLAUDE_CODE_SESSION_ID 가 없음 — Claude Code 대화 안에서 실행해야 함",
                "CLAUDE_CODE_SESSION_ID is not set — run this inside a Claude Code conversation"
            ))
        });
    }
    if is_hex_dash_36(key) {
        return Ok(key.to_string());
    }
    if is_hex_prefix(key) {
        let rows = db::column(con, "SELECT DISTINCT session_id FROM sessions WHERE session_id LIKE ?", [format!("{key}%")])?;
        if rows.len() == 1 {
            return Ok(rows[0].clone());
        }
    }
    let low = key.to_lowercase();
    let mut nodes = Vec::new();
    for sid in db::column(con, "SELECT session_id FROM nodes", [])? {
        if title_of(con, &sid, None)?.to_lowercase().contains(&low) {
            nodes.push(sid);
        }
    }
    if nodes.len() == 1 {
        return Ok(nodes.remove(0));
    }
    let mut cands = nodes;
    if cands.is_empty() && allow_sessions {
        let q = format!("%{key}%");
        cands = db::column(
            con,
            "SELECT session_id FROM sessions WHERE agent_name LIKE ? OR ai_title LIKE ? OR first_prompt LIKE ? \
             OR session_id IN (SELECT session_id FROM labels WHERE label LIKE ?) ORDER BY mtime DESC LIMIT 10",
            params![q, q, q, q],
        )?;
        if cands.len() == 1 {
            return Ok(cands.remove(0));
        }
    }
    if cands.is_empty() {
        return exit(tr!(format!("'{key}' 에 맞는 대화를 찾지 못함"), format!("No conversation matches '{key}'")));
    }
    let mut lines = vec![tr!(
        format!("'{key}' 후보가 여러 개 — 세션 ID 앞부분으로 다시 지정:"),
        format!("'{key}' matches several conversations — specify a session ID prefix:")
    )];
    for c in cands.iter().take(10) {
        lines.push(format!("  {}  {}", cprefix(c, 8), title_of(con, c, None)?));
    }
    exit(lines.join("\n"))
}

fn add_node(con: &Connection, sid: &str, x: Option<f64>, y: Option<f64>) -> Res<bool> {
    if node(con, sid)?.is_some() {
        return Ok(false);
    }
    let Some(path) = find_transcript(sid) else {
        return exit(tr!(format!("대화 기록을 찾지 못함: {sid}"), format!("Transcript not found: {sid}")));
    };
    let cwd = match db::query_one(con, "SELECT cwd FROM sessions WHERE session_id=?", [sid])? {
        Some(r) => r.get("cwd").cloned().unwrap_or(Value::Null),
        None => json!(parse_meta(&path, None)?.cwd),
    };
    let space = current_space(con)?;
    let (x, y) = match (x, y) {
        (Some(x), Some(y)) => (x, y),
        _ => {
            let k: i64 = con.query_row("SELECT COUNT(*) FROM placements WHERE space=?", [&space], |r| r.get(0))?;
            ((260 + (k % 4) * 300) as f64, (160 + (k / 4) * 170) as f64)
        }
    };
    let now = util::now();
    con.execute(
        "INSERT INTO nodes(session_id, transcript_path, cwd, added_at) VALUES(?,?,?,?)",
        params![sid, util::path_str(&path), db::sql(Some(&cwd)), now],
    )?;
    con.execute(
        "INSERT OR IGNORE INTO placements(session_id, space, x, y, added_at) VALUES(?,?,?,?,?)",
        params![sid, space, x, y, now],
    )?;
    Ok(true)
}

/// Workspaces this conversation sits in (order placed)
fn spaces_of(con: &Connection, sid: &str) -> Res<Vec<String>> {
    db::column(con, "SELECT space FROM placements WHERE session_id=? ORDER BY added_at", [sid])
}

/// The workspace the app shows now (default if it was deleted)
fn current_space(con: &Connection) -> Res<String> {
    let sp = Some(setting(con, "current_space")?).filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_SPACE.into());
    if db::query_one(con, "SELECT 1 FROM spaces WHERE id=?", [&sp])?.is_none() {
        return Ok(DEFAULT_SPACE.into());
    }
    Ok(sp)
}

fn space_name(con: &Connection, sp: &str) -> Res<String> {
    Ok(match db::query_one(con, "SELECT name FROM spaces WHERE id=?", [if sp.is_empty() { DEFAULT_SPACE } else { sp }])? {
        Some(r) => util::py_str(r.get("name")),
        None => tr!("기본", "Main"),
    })
}

fn link(con: &Connection, src: &str, dst: &str, both: bool) -> Res<bool> {
    if src == dst {
        return exit(tr!("같은 대화끼리는 연결할 수 없음", "Can't link a conversation to itself"));
    }
    for s in [src, dst] {
        add_node(con, s, None, None)?;
    }
    let now = util::now();
    let mut new = 0;
    let pairs: Vec<(&str, &str)> = if both { vec![(src, dst), (dst, src)] } else { vec![(src, dst)] };
    for (s, d) in pairs {
        new += con.execute("INSERT OR IGNORE INTO links(src, dst, created_at) VALUES(?,?,?)", params![s, d, now])?;
        if node(con, s)?.is_none_or(|n| n.i("summary_version") == 0) {
            spawn_summarize(s); // only the sending side needs a summary
        }
    }
    Ok(new > 0)
}

fn arrow(con: &Connection, a: &str, b: &str) -> Res<String> {
    let ab = db::query_one(con, "SELECT 1 FROM links WHERE src=? AND dst=?", params![a, b])?.is_some();
    let ba = db::query_one(con, "SELECT 1 FROM links WHERE src=? AND dst=?", params![b, a])?.is_some();
    let sym = match (ab, ba) {
        (true, true) => "⇄".to_string(),
        (true, false) => "→".to_string(),
        (false, true) => "←".to_string(),
        _ => tr!("(연결 없음)", "(not linked)"),
    };
    Ok(format!("«{}» {sym} «{}»", title_of(con, a, None)?, title_of(con, b, None)?))
}

/// Every arrow in the graph and where its receiver stands: the plugin's `/ctx links`, for people without the app
fn print_links(con: &Connection) -> Res<()> {
    let rows = db::query(
        con,
        "SELECT l.src, l.dst, COALESCE(n.summary_version, 0) AS sv, i.version AS got FROM links l \
         LEFT JOIN nodes n ON n.session_id = l.src LEFT JOIN injections i ON i.target = l.dst AND i.source = l.src \
         ORDER BY l.created_at",
        [],
    )?;
    if rows.is_empty() {
        println!("{}", tr!("아직 연결이 없어요. /ctx link <대화> 로 이어요.", "No links yet. Link conversations with /ctx link <conversation>."));
        return Ok(());
    }
    for r in &rows {
        let (src, dst) = (r.s("src").unwrap_or_default(), r.s("dst").unwrap_or_default());
        let sv = r.i("sv");
        let got = r.get("got").and_then(Value::as_i64);
        let state = match got {
            _ if sv == 0 => tr!("요약 준비 중", "summary in progress"),
            Some(g) if g >= sv => format!("{} (v{sv})", tr!("최신", "up to date")),
            Some(g) => tr!(format!("다음 메시지에 들어갈 요약 v{sv} (받은 버전 v{g})"), format!("v{sv} goes with the next message (has v{g})")),
            None => tr!(format!("다음 메시지에 들어갈 요약 v{sv} (아직 안 받음)"), format!("v{sv} goes with the next message (nothing received yet)")),
        };
        println!(
            "«{}» ({}) → «{}» ({})  ·  {state}",
            title_of(con, &src, None)?,
            cprefix(&src, 8),
            title_of(con, &dst, None)?,
            cprefix(&dst, 8)
        );
    }
    Ok(())
}

fn print_status(con: &Connection, sid: &str) -> Res<()> {
    let Some(n) = node(con, sid)? else {
        println!(
            "{}",
            tr!(
                format!("이 대화({})는 아직 그래프에 없음. /ctx add 로 추가.", cprefix(sid, 8)),
                format!("This conversation ({}) isn't in the graph yet. Add it with /ctx add.", cprefix(sid, 8))
            )
        );
        return Ok(());
    };
    let mut spaces = spaces_of(con, sid)?;
    if spaces.is_empty() {
        spaces.push(DEFAULT_SPACE.into());
    }
    let names: Vec<String> = spaces.iter().map(|sp| space_name(con, sp).map(|n| format!("«{n}»"))).collect::<Res<_>>()?;
    let err = n.s("summary_error").filter(|e| !e.is_empty()).map(|e| format!("  ⚠ {e}")).unwrap_or_default();
    println!(
        "«{}»  ({})  {} v{}{} {}{err}",
        title_of(con, sid, None)?,
        cprefix(sid, 8),
        tr!("요약", "summary"),
        n.i("summary_version"),
        tr!("  · 작업 공간", "  · workspace"),
        names.join(", ")
    );
    let (srcs, dsts) = (sources_of(con, sid)?, targets_of(con, sid)?);
    if srcs.is_empty() && dsts.is_empty() {
        println!("{}", tr!("연결된 대화 없음", "No linked conversations"));
    }
    for nid in &srcs {
        let m = node(con, nid)?.unwrap_or_default();
        let inj = db::query_one(con, "SELECT version FROM injections WHERE target=? AND source=?", params![sid, nid])?;
        let state = if m.i("summary_version") != 0 {
            format!("{} v{}", tr!("요약", "summary"), m.i("summary_version"))
        } else {
            tr!("요약 준비 중", "summary in progress")
        };
        let got = match inj {
            Some(r) => format!("{} v{}", tr!("받은 버전", "received"), r.i("version")),
            None => tr!("아직 안 받음", "not received yet"),
        };
        let mark = if dsts.contains(nid) { "⇄" } else { "←" };
        println!("  {mark} {}: «{}» ({}) · {state} · {got}", tr!("받음", "from"), title_of(con, nid, None)?, cprefix(nid, 8));
    }
    for nid in &dsts {
        if srcs.contains(nid) {
            continue;
        }
        println!("  → {}: «{}» ({})", tr!("보냄", "to"), title_of(con, nid, None)?, cprefix(nid, 8));
    }
    Ok(())
}
