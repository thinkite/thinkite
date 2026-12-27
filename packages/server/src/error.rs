//! Everything a request can fail with, and how that looks to the client.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use crate::input::Mismatch;

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Stands for a mistake of ours that made a piece of work stop in the middle. The log has the details.
pub fn crash() -> Error {
    anyhow::anyhow!("Unexpected server error").into()
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{problem}")]
    Input { problem: Mismatch, kind: &'static str },
    #[error("{0}")]
    Refused(String),
    /// One field of the request names something that does not work.
    #[error("{message}")]
    Field { message: String, field: &'static str },
    #[error("Cannot fork empty session: {0}")]
    NothingToFork(String),
    #[error("{0}")]
    Cursor(&'static str),
    #[error("Session not found: {0}")]
    SessionNotFound(String),
    #[error("Message not found: {message}")]
    MessageNotFound { session: String, message: String },
    #[error("Session is busy: {0}")]
    Busy(String),
    #[error("Location not found: {0}")]
    LocationNotFound(String),
    #[error("File not found: {0}")]
    FileNotFound(String),
    #[error("Directory not found: {0}")]
    FolderNotFound(String),
    #[error("Permission request not found: {0}")]
    PermissionNotFound(String),
    #[error("Saved permission not found: {0}")]
    PermissionSavedNotFound(String),
    #[error("Shell command not found: {0}")]
    ShellNotFound(String),
    #[error("PTY session not found: {0}")]
    TerminalNotFound(String),
    #[error("{0}")]
    Forbidden(&'static str),
    #[error("Command not found: {0}")]
    CommandNotFound(String),
    /// The command is there, but it went wrong.
    #[error("{message}")]
    Command { name: String, message: String },
    #[error("Instruction entry value is {actual} bytes; the limit is {most} bytes")]
    TooLarge { actual: usize, most: usize },
    #[error("Agent not found: {0}")]
    AgentNotFound(String),
    #[error("Provider not found: {0}")]
    ProviderNotFound(String),
    #[error("Integration not found: {0}")]
    IntegrationNotFound(String),
    #[error("MCP server not found: {0}")]
    ToolServerNotFound(String),
    #[error("Integration method not found: {method}")]
    MethodNotFound { integration: String, method: String },
    #[error("OAuth attempt not found: {id}")]
    AttemptNotFound { integration: String, id: String },
    /// The request makes no sense at the moment.
    #[error("{message}")]
    Invalid { message: String, kind: Option<&'static str>, field: Option<&'static str> },
    #[error("Form not found: {0}")]
    FormNotFound(String),
    #[error("Form already settled: {0}")]
    FormSettled(String),
    #[error("{message}")]
    FormAnswer { id: String, message: String },
    /// It does not fit what is there already.
    #[error("{message}")]
    Conflict { message: String, resource: String },
    #[error("{message}")]
    Unavailable { message: String, service: &'static str },
    #[error("Unsupported content-type: {0}")]
    ContentType(String),
    /// Our own fault. The client only gets a number that is also in the log.
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

macro_rules! internal {
    ($($error:ty),*) => {$(
        impl From<$error> for Error {
            fn from(error: $error) -> Self {
                Self::Internal(error.into())
            }
        }
    )*};
}
internal!(rusqlite::Error, serde_json::Error, std::io::Error);

impl Error {
    /// An account could not be connected.
    pub fn login(message: impl Into<String>) -> Self {
        Self::Invalid { message: message.into(), kind: Some("integration_authorization"), field: None }
    }
}

impl From<tokio_rusqlite::Error<Error>> for Error {
    fn from(error: tokio_rusqlite::Error<Error>) -> Self {
        match error {
            tokio_rusqlite::Error::Error(error) => error,
            _ => Self::Internal(anyhow::anyhow!("the database is closed")),
        }
    }
}

fn missing(tag: &str, field: &str, id: String, message: String) -> (StatusCode, Value) {
    (StatusCode::NOT_FOUND, json!({"_tag": tag, field: id, "message": message}))
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let message = self.to_string();
        let (status, body): (StatusCode, Value) = match self {
            Self::Input { kind, .. } => {
                (StatusCode::BAD_REQUEST, json!({"_tag": "InvalidRequestError", "message": message, "kind": kind}))
            }
            Self::Refused(_) => (StatusCode::BAD_REQUEST, json!({"_tag": "InvalidRequestError", "message": message})),
            Self::Field { field, .. } => {
                (StatusCode::BAD_REQUEST, json!({"_tag": "InvalidRequestError", "message": message, "field": field}))
            }
            Self::NothingToFork(_) => (
                StatusCode::BAD_REQUEST,
                json!({"_tag": "InvalidRequestError", "message": message, "kind": "empty_session"}),
            ),
            Self::MessageNotFound { session, message: id } => (
                StatusCode::NOT_FOUND,
                json!({"_tag": "MessageNotFoundError", "sessionID": session, "messageID": id, "message": message}),
            ),
            Self::Busy(id) => {
                (StatusCode::CONFLICT, json!({"_tag": "SessionBusyError", "sessionID": id, "message": message}))
            }
            Self::Command { name, .. } => (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"_tag": "CommandExecutionError", "command": name, "message": message}),
            ),
            Self::TooLarge { actual, most } => (
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "_tag": "InstructionEntryValueTooLargeError",
                    "actualBytes": actual,
                    "maxBytes": most,
                    "message": message,
                }),
            ),
            Self::Cursor(_) => (StatusCode::BAD_REQUEST, json!({"_tag": "InvalidCursorError", "message": message})),
            Self::SessionNotFound(id) => missing("SessionNotFoundError", "sessionID", id, message),
            Self::LocationNotFound(directory) => (
                StatusCode::NOT_FOUND,
                json!({"_tag": "LocationNotFoundError", "location": {"directory": directory}, "message": message}),
            ),
            Self::FileNotFound(path) | Self::FolderNotFound(path) => {
                missing("FileNotFoundError", "path", path, message)
            }
            Self::PermissionNotFound(id) => missing("PermissionNotFoundError", "requestID", id, message),
            Self::PermissionSavedNotFound(id) => missing("PermissionSavedNotFoundError", "id", id, message),
            Self::ShellNotFound(id) => missing("ShellNotFoundError", "id", id, message),
            Self::CommandNotFound(id) => missing("CommandNotFoundError", "command", id, message),
            Self::AgentNotFound(id) => missing("AgentNotFoundError", "agentID", id, message),
            Self::ProviderNotFound(id) => missing("ProviderNotFoundError", "providerID", id, message),
            Self::IntegrationNotFound(id) => missing("IntegrationNotFoundError", "integrationID", id, message),
            Self::TerminalNotFound(id) => missing("PtyNotFoundError", "ptyID", id, message),
            Self::Forbidden(_) => (StatusCode::FORBIDDEN, json!({"_tag": "ForbiddenError", "message": message})),
            Self::ToolServerNotFound(name) => missing("McpServerNotFoundError", "server", name, message),
            Self::MethodNotFound { integration, method } => (
                StatusCode::NOT_FOUND,
                json!({
                    "_tag": "IntegrationMethodNotFoundError",
                    "integrationID": integration,
                    "methodID": method,
                    "message": message,
                }),
            ),
            Self::AttemptNotFound { integration, id } => (
                StatusCode::NOT_FOUND,
                json!({
                    "_tag": "IntegrationAttemptNotFoundError",
                    "integrationID": integration,
                    "attemptID": id,
                    "message": message,
                }),
            ),
            Self::Invalid { kind, field, .. } => {
                let mut body = json!({"_tag": "InvalidRequestError", "message": message});
                for (name, value) in [("kind", kind), ("field", field)] {
                    if let Some(value) = value {
                        body[name] = value.into();
                    }
                }
                (StatusCode::BAD_REQUEST, body)
            }
            Self::FormNotFound(id) => missing("FormNotFoundError", "id", id, message),
            Self::FormSettled(id) => {
                (StatusCode::CONFLICT, json!({"_tag": "FormAlreadySettledError", "id": id, "message": message}))
            }
            Self::FormAnswer { id, .. } => {
                (StatusCode::BAD_REQUEST, json!({"_tag": "FormInvalidAnswerError", "id": id, "message": message}))
            }
            Self::Conflict { resource, .. } => {
                (StatusCode::CONFLICT, json!({"_tag": "ConflictError", "message": message, "resource": resource}))
            }
            Self::Unavailable { service, .. } => (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"_tag": "ServiceUnavailableError", "message": message, "service": service}),
            ),
            Self::ContentType(_) => return (StatusCode::UNSUPPORTED_MEDIA_TYPE, message).into_response(),
            Self::Internal(error) => {
                let reference = format!("err_{:08x}", rand::random::<u32>());
                tracing::error!(%reference, "{error:?}");
                let message = "Server failed to handle the request. Check server logs for details.";
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({"_tag": "UnknownError", "message": message, "ref": reference}),
                )
            }
        };
        (status, Json(body)).into_response()
    }
}
