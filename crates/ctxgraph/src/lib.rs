//! CtxGraph backend: Claude Code conversations are nodes, links share context.
//!
//! No server. The app and the Claude Code hooks share one SQLite file (graph.sqlite).
//! This crate is the cross-platform port of `bin/ctxgraph.py`: same commands, same database
//! format, same output. The Python file stays the reference until the port reaches parity.

#[macro_use]
pub mod i18n;
pub mod agents;
pub mod cli;
pub mod db;
pub mod edit;
pub mod error;
pub mod hook;
pub mod inject;
pub mod install;
pub mod models;
pub mod paths;
pub mod procs;
pub mod pty;
pub mod pyjson;
pub mod scan;
pub mod scope;
pub mod settings;
pub mod sleep;
pub mod summary;
pub mod transcript;
pub mod util;

/// Same as the app's CFBundleShortVersionString (tests/test_schema.py checks the Python one)
pub const VERSION: &str = "0.2.0";

/// graph.sqlite format number (PRAGMA user_version). Bump together with the app's Schema.version.
pub const SCHEMA_VERSION: i64 = 3;
