use std::fmt;

#[derive(Debug)]
pub enum Error {
    /// Python `SystemExit(msg)`: message on stderr, exit code 1
    Exit(String),
    /// Python `RuntimeError`: callers catch it and show the message
    Runtime(String),
    /// The database was made by a newer CtxGraph
    NewerSchema(i64),
    Sql(rusqlite::Error),
    Io(std::io::Error),
    Json(serde_json::Error),
}

pub type Res<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Exit(m) | Error::Runtime(m) => f.write_str(m),
            Error::NewerSchema(v) => f.write_str(&crate::db::newer_schema_message(*v)),
            Error::Sql(e) => write!(f, "{e}"),
            Error::Io(e) => write!(f, "{e}"),
            Error::Json(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Sql(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Json(e)
    }
}

pub fn exit<T>(m: impl Into<String>) -> Res<T> {
    Err(Error::Exit(m.into()))
}

pub fn runtime<T>(m: impl Into<String>) -> Res<T> {
    Err(Error::Runtime(m.into()))
}
