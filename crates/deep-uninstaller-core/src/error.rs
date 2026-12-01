use std::io;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Message(String),

    #[error("Eingabe-Fehler: {0}")]
    Validation(String),

    #[error("IO-Fehler: {0}")]
    Io(#[from] io::Error),

    #[error("JSON-Fehler: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Der Befehl wurde nach einem Timeout beendet: {0}")]
    Timeout(String),

    #[error("Die Befehlsausgabe hat das Speicherlimit überschritten: {0}")]
    BufferLimit(String),

    #[error("Systembefehl fehlgeschlagen: {0}")]
    Command(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn message(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::Validation(message.into())
    }
}

pub trait ResultExt<T> {
    fn context(self, context: impl Into<String>) -> Result<T>;
}

impl<T> ResultExt<T> for Result<T> {
    fn context(self, context: impl Into<String>) -> Result<T> {
        self.map_err(|error| Error::Message(format!("{}: {error}", context.into())))
    }
}
