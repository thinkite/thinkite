//! The ways to connect an account.

use serde::Serialize;
use serde_with::skip_serializing_none;

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Method {
    Key {
        label: Option<String>,
    },
    /// A variable of the server holds the key.
    Env {
        names: Vec<String>,
    },
    OAuth {
        id: String,
        label: String,
    },
}
