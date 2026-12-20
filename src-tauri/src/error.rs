//! What a command answers when it can't do its job: a code that the interface
//! translates (`src/i18n/*/errors.ts`), and git's own words when there are any.

use std::collections::BTreeMap;
use std::fmt;

use serde::Serialize;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Error {
    /// Empty when nobody explains it better than `detail`.
    pub code: &'static str,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<&'static str, String>,
    /// The message of git, or of the system, as it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl Error {
    pub fn new(code: &'static str) -> Self {
        Self { code, params: BTreeMap::new(), detail: None }
    }

    /// A value for the text, such as the name of a file.
    pub fn with(mut self, name: &'static str, value: impl ToString) -> Self {
        self.params.insert(name, value.to_string());
        self
    }

    pub fn detail(mut self, detail: impl ToString) -> Self {
        self.detail = Some(detail.to_string());
        self
    }

    /// Git's own words, to look for something in them.
    pub fn text(&self) -> &str {
        self.detail.as_deref().unwrap_or_default()
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{} {:?} {}", self.code, self.params, self.text())
    }
}

/// A string written in the code is a code…
impl From<&'static str> for Error {
    fn from(code: &'static str) -> Self {
        Self::new(code)
    }
}

/// …and one made while running is somebody else's message.
impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::new("").detail(message)
    }
}

impl From<git2::Error> for Error {
    fn from(e: git2::Error) -> Self {
        let code = match e.class() {
            git2::ErrorClass::Odb | git2::ErrorClass::Zlib => crate::commits::DAMAGED,
            // Such as SHA-256, or references kept in tables.
            _ if ["unsupported extension", "unknown object format"].iter().any(|t| e.message().contains(t)) => "repoFormat",
            _ => "",
        };
        Self::new(code).detail(e.message())
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::new("").detail(e)
    }
}

impl PartialEq<&str> for Error {
    fn eq(&self, code: &&str) -> bool {
        self.code == *code
    }
}
