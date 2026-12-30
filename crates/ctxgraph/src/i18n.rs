//! Language: the app passes CTXGRAPH_LANG (ko·en) and it is kept in settings.lang. Hooks follow settings.

use rusqlite::Connection;
use std::sync::Mutex;

static LANG: Mutex<Option<&'static str>> = Mutex::new(None);

fn set(l: &'static str) {
    *LANG.lock().unwrap_or_else(|e| e.into_inner()) = Some(l);
}

fn stored(con: &Connection) -> Option<String> {
    con.query_row("SELECT value FROM settings WHERE key='lang'", [], |r| r.get::<_, Option<String>>(0))
        .ok()
        .flatten()
}

/// The fallback when neither CTXGRAPH_LANG nor settings.lang decides (the cross-platform app passes the OS
/// language here). This process only, nothing is stored: a saved settings.lang still wins at the next connect.
pub fn set_default(l: &str) {
    set(if l.to_lowercase().starts_with("ko") { "ko" } else { "en" });
}

pub fn init_lang(con: Option<&Connection>) -> &'static str {
    if let Ok(env) = std::env::var("CTXGRAPH_LANG") {
        if !env.is_empty() {
            let l = if env.to_lowercase().starts_with("ko") { "ko" } else { "en" };
            set(l);
            if let Some(con) = con {
                if stored(con).as_deref() != Some(l) {
                    let _ = con.execute("INSERT OR REPLACE INTO settings(key, value) VALUES('lang', ?)", [l]);
                }
            }
            return l;
        }
    }
    if let Some(con) = con {
        match stored(con).as_deref() {
            Some("ko") => {
                set("ko");
                return "ko";
            }
            Some("en") => {
                set("en");
                return "en";
            }
            _ => {}
        }
    }
    let mut g = LANG.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        let ko = std::env::var("LANG").unwrap_or_default().to_lowercase().starts_with("ko");
        *g = Some(if ko { "ko" } else { "en" });
    }
    g.unwrap_or("en")
}

pub fn lang() -> &'static str {
    let cur = *LANG.lock().unwrap_or_else(|e| e.into_inner());
    match cur {
        Some(l) => l,
        None => init_lang(None),
    }
}

pub fn is_ko() -> bool {
    lang() == "ko"
}

/// Text in the app language. Only the chosen branch is evaluated, so `format!` arguments are fine.
#[macro_export]
macro_rules! tr {
    ($ko:expr, $en:expr $(,)?) => {
        if $crate::i18n::is_ko() {
            ::std::string::String::from($ko)
        } else {
            ::std::string::String::from($en)
        }
    };
}
