//! Terminals beside a session. A client watches one over a WebSocket. Binary frames are output, and what was typed in the
//! other direction. Text frames are JSON: the server tells `{"type":"state","size":{"cols","rows"},"controls"}` and
//! `{"type":"exited","exitCode"}`, and the client the size of its window, `{"cols","rows"}`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use axum::extract::{Request, State, WebSocketUpgrade};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::App;
use super::input::{self, Id, Terminal};
use super::sites::may_connect;
use crate::error::{Error, Result};
use crate::terminal::{New, Next, Size, Watch};

const TICKET_HEADER: &str = "x-opencode-ticket";
/// How long a ticket can be used.
const VALID: Duration = Duration::from_secs(60);
/// Proxies hang up when nothing is said for long.
const QUIET: Duration = Duration::from_secs(20);
const UNAVAILABLE: u16 = 4404;
/// If nobody says how large the window is.
const USUAL: Size = Size { cols: 80, rows: 24 };

/// Lets a browser open one terminal once. It cannot send a password along with a WebSocket.
#[derive(Default)]
pub struct Tickets(Mutex<HashMap<String, (String, Instant)>>);

impl Tickets {
    fn issue(&self, terminal: &str) -> String {
        let mut tickets = self.0.lock().unwrap();
        tickets.retain(|_, (_, since)| since.elapsed() < VALID);
        let ticket = Uuid::new_v4().to_string();
        tickets.insert(ticket.clone(), (terminal.to_owned(), Instant::now()));
        ticket
    }

    fn redeem(&self, ticket: &str, terminal: &str) -> bool {
        let mut tickets = self.0.lock().unwrap();
        let fits = |(own, since): &(String, Instant)| own == terminal && since.elapsed() < VALID;
        tickets.get(ticket).is_some_and(fits) && tickets.remove(ticket).is_some()
    }
}

/// Whether the ticket in the address stands for the password. It is checked when the terminal is opened.
pub fn has_ticket(request: &Request) -> bool {
    let terminal = request.uri().path().strip_prefix("/api/experimental/persistent-pty/");
    let opens = terminal.and_then(|path| path.strip_suffix("/connect")).is_some_and(|id| !id.contains('/'));
    opens && request.method() == Method::GET && ticket_of(request).is_some()
}

/// The ticket in the address, if there is one and it is not empty.
fn ticket_of(request: &Request) -> Option<String> {
    let query = request.uri().query().unwrap_or_default();
    let mut tickets = url::form_urlencoded::parse(query.as_bytes()).filter(|(name, _)| name == "ticket");
    tickets.next().map(|(_, ticket)| ticket.into_owned()).filter(|ticket| !ticket.is_empty())
}

pub async fn list(State(app): super::State, Id(session): Id) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.terminals.list(&session)})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Create {
    /// The shell of the user, if there is none.
    command: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    /// Seen from the folder of the session.
    #[serde(default)]
    cwd: String,
    size: Option<Size>,
}

pub async fn create(
    State(app): super::State,
    Id(session): Id,
    input::Json(create): input::Json<Create>,
) -> Result<Json<Value>> {
    let folder = app.sessions.get(&session).await?.location.directory;
    let (command, args) = match create.command {
        Some(command) => (command, create.args),
        None => {
            let shell = crate::run::shell_of(&app.config.entries(&folder).await?);
            (shell.to_string_lossy().into_owned(), vec!["-l".to_owned()])
        }
    };
    let cwd = Path::new(&folder).join(create.cwd).to_string_lossy().into_owned();
    let new = New { command, args, cwd, size: create.size.unwrap_or(USUAL) };
    Ok(Json(json!({"data": app.engine.terminals.create(&session, new)?})))
}

pub async fn remove(State(app): super::State, Terminal(id): Terminal) -> Result<StatusCode> {
    app.engine.terminals.remove(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn ticket(State(app): super::State, Terminal(id): Terminal, headers: HeaderMap) -> Result<Json<Value>> {
    // Other web sites cannot send this header without asking first.
    if headers.get(TICKET_HEADER).is_none_or(|value| value != "1") || !may_connect(&headers) {
        return Err(Error::Forbidden("Invalid persistent PTY connect token request"));
    }
    app.engine.terminals.check(&id)?;
    Ok(Json(json!({"data": {"ticket": app.tickets.issue(&id), "expires_in": VALID.as_secs()}})))
}

pub async fn connect(
    State(app): super::State,
    Terminal(id): Terminal,
    upgrade: WebSocketUpgrade,
    request: Request,
) -> Response {
    if !may_connect(request.headers()) || ticket_of(&request).is_some_and(|ticket| !app.tickets.redeem(&ticket, &id)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.on_upgrade(async move |mut socket| {
        let mut close = CloseFrame { code: close_code::NORMAL, reason: "".into() };
        match app.engine.terminals.watch(&id) {
            // Fails only when the client is gone.
            Ok(watch) => drop(follow(&app, watch, &mut socket).await),
            Err(_) => close = CloseFrame { code: UNAVAILABLE, reason: "there is no such terminal".into() },
        }
        let _ = socket.send(Message::Close(Some(close))).await;
    })
}

async fn follow(app: &App, mut watch: Watch, socket: &mut WebSocket) -> Result<(), axum::Error> {
    let state = |state: crate::terminal::State| {
        Message::text(json!({"type": "state", "size": state.size, "controls": state.controls}).to_string())
    };
    loop {
        let message = tokio::select! {
            next = watch.next() => match next {
                Next::Picture(now, picture) => {
                    socket.send(state(now)).await?;
                    Message::Binary(picture)
                }
                Next::Output(output) => Message::Binary(output),
                Next::State(now) => state(now),
                Next::Ended(exit) => {
                    return socket.send(Message::text(json!({"type": "exited", "exitCode": exit}).to_string())).await;
                }
            },
            message = socket.recv() => {
                match message.transpose()? {
                    Some(Message::Binary(typed)) => watch.write(typed),
                    Some(Message::Text(size)) => {
                        if let Ok(size) = serde_json::from_str(&size) {
                            watch.resize(size);
                        }
                    }
                    Some(Message::Close(_)) | None => return Ok(()),
                    Some(_) => {}
                }
                continue;
            }
            () = tokio::time::sleep(QUIET) => Message::Ping(Default::default()),
            () = app.stop.cancelled() => return Ok(()),
        };
        socket.send(message).await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ticket_opens_one_terminal_once() {
        let tickets = Tickets::default();
        let ticket = tickets.issue("a");
        assert!(!tickets.redeem(&ticket, "b"));
        assert!(tickets.redeem(&ticket, "a"));
        assert!(!tickets.redeem(&ticket, "a"));
    }
}
