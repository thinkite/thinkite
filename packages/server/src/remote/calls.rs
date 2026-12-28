//! The first connection of a device: one stream with messages in both directions, each a JSON text after its length. The
//! device says hello with its credential, and then asks for what only the server's own computer knows.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf, absolute};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use bytes::Bytes;
use chrono::{DateTime, SecondsFormat};
use futures_util::{SinkExt, Stream, StreamExt};
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{Join, join};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::timeout;
use tokio_stream::StreamMap;
use tokio_util::codec::{Framed, LengthDelimitedCodec};

use super::credential::Refusal;
use super::gate::{Gate, refuse};
use crate::changes;
use crate::event::Event;
use crate::id;
use crate::run::Engine;
use crate::sort::by_name;

/// Devices with another 0.x cannot talk to us.
const VERSION: &str = "0.5.1";
/// How long a device may take to say hello, and to read why it may not come in.
const HELLO: Duration = Duration::from_secs(10);
const FAREWELL: Duration = Duration::from_secs(2);
/// The codes for closing a connection.
const DONE: u32 = 0;
const TIMEOUT: u32 = 2;
/// No device sends more at once.
const LONGEST: usize = 1024 * 1024;
const MAX_RECENT: usize = 10;

type Wire = Framed<Join<RecvStream, SendStream>, LengthDelimitedCodec>;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Message {
    Hello {
        protocol_version: String,
        credential: Option<String>,
    },
    #[serde(rename = "renew_credential")]
    Renew {
        credential: String,
    },
    Ping {
        t: Value,
    },
    SubscribeGitStatus {
        request_id: String,
        cwd: String,
    },
    UnsubscribeGitStatus {
        request_id: String,
        cwd: String,
    },
    SubscribeForwardPorts {
        request_id: String,
    },
    UnsubscribeForwardPorts {
        request_id: String,
    },
    #[serde(untagged)]
    Question(Question),
}

/// What takes a while to answer.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Question {
    ListDirectory {
        request_id: String,
        path: String,
        #[serde(default)]
        include_files: bool,
        #[serde(default)]
        include_hidden: bool,
    },
    GetFilesystemRoots {
        request_id: String,
    },
    GetForwardPorts {
        request_id: String,
    },
}

#[derive(Clone)]
pub struct Calls {
    pub gate: Gate,
    pub engine: Arc<Engine>,
}

impl fmt::Debug for Calls {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Calls")
    }
}

impl ProtocolHandler for Calls {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let Ok(hello) = timeout(HELLO, first(&connection)).await else {
            connection.close(TIMEOUT.into(), b"timeout");
            return Ok(());
        };
        let Some((mut wire, message)) = hello else { return Ok(()) };
        let device = connection.remote_id();
        match message {
            Some(Message::Hello { protocol_version, credential }) if is_compatible(&protocol_version) => {
                if let Err(refusal) = self.gate.welcome(device, credential.as_deref()).await {
                    farewell(wire, unauthenticated(refusal)).await;
                    refuse(&connection, refusal);
                    return Ok(());
                }
            }
            Some(Message::Hello { protocol_version, .. }) => {
                let message = format!("the server speaks {VERSION}, the device {protocol_version}");
                let mut error = failure(None, "incompatible_protocol", message);
                error["protocolVersion"] = VERSION.into();
                farewell(wire, error).await;
                connection.close(DONE.into(), b"");
                return Ok(());
            }
            _ => {
                let message = "hello required before any other frame".to_owned();
                farewell(wire, failure(None, "incompatible_protocol", message)).await;
                connection.close(DONE.into(), b"");
                return Ok(());
            }
        }
        if send(&mut wire, json!({"type": "server_info", "protocolVersion": VERSION})).await.is_err() {
            return Ok(());
        }
        let refusal = tokio::select! {
            refusal = self.talk(&connection, &mut wire) => refusal,
            refusal = self.gate.end(device) => Some(refusal),
        };
        if let Some(refusal) = refusal {
            self.gate.turn_out(device, refusal);
            farewell(wire, unauthenticated(refusal)).await;
            refuse(&connection, refusal);
        }
        Ok(())
    }
}

/// Opens the stream and reads its first message, if that can be understood.
async fn first(connection: &Connection) -> Option<(Wire, Option<Message>)> {
    let (send, recv) = connection.accept_bi().await.ok()?;
    let codec = LengthDelimitedCodec::builder().max_frame_length(LONGEST).new_codec();
    let mut wire = Framed::new(join(recv, send), codec);
    let message = wire.next().await?.ok()?;
    Some((wire, serde_json::from_slice(&message).ok()))
}

impl Calls {
    /// Goes on until the device leaves, or shows a credential that does not count.
    async fn talk(&self, connection: &Connection, wire: &mut Wire) -> Option<Refusal> {
        let mut folders: StreamMap<String, Pin<Box<dyn Stream<Item = ()> + Send>>> = StreamMap::new();
        let mut hosted: Option<mpsc::Receiver<Event>> = None;
        let mut answers = JoinSet::new();
        loop {
            let message = tokio::select! {
                message = wire.next() => {
                    // Something newer than this server is ignored.
                    let Ok(message) = serde_json::from_slice::<Value>(&message?.ok()?) else { continue };
                    message
                }
                Some((cwd, ())) = folders.next() => {
                    send(wire, json!({"type": "gitStatus", "cwd": cwd})).await.ok()?;
                    continue;
                }
                event = next(&mut hosted) => {
                    if event.is_none() {
                        // Too much happened at once.
                        hosted = Some(self.follow());
                    }
                    send(wire, json!({"type": "forwardPorts", "ports": self.ports().await})).await.ok()?;
                    continue;
                }
                Some(answer) = answers.join_next() => {
                    if let Ok(answer) = answer {
                        send(wire, answer).await.ok()?;
                    }
                    continue;
                }
            };
            let done = |kind: &str, id: String| json!({"type": format!("{kind}.response"), "requestId": id});
            let answer = match Message::deserialize(&message) {
                Ok(Message::Hello { .. }) => continue,
                Ok(Message::Ping { t }) => json!({"type": "pong", "t": id::now(), "echoT": t}),
                Ok(Message::Renew { credential }) => {
                    if let Err(refusal) = self.gate.welcome(connection.remote_id(), Some(&credential)).await {
                        return Some(refusal);
                    }
                    json!({"type": "credential_renewed"})
                }
                Ok(Message::SubscribeGitStatus { request_id, cwd }) => {
                    let changes = changes::of(Path::new(&cwd), &self.engine.paths.home);
                    folders.insert(cwd.clone(), Box::pin(changes));
                    let mut answer = done("subscribeGitStatus", request_id);
                    answer["cwd"] = cwd.into();
                    answer
                }
                Ok(Message::UnsubscribeGitStatus { request_id, cwd }) => {
                    folders.remove(&cwd);
                    done("unsubscribeGitStatus", request_id)
                }
                Ok(Message::SubscribeForwardPorts { request_id }) => {
                    hosted = Some(self.follow());
                    done("subscribeForwardPorts", request_id)
                }
                Ok(Message::UnsubscribeForwardPorts { request_id }) => {
                    hosted = None;
                    done("unsubscribeForwardPorts", request_id)
                }
                Ok(Message::Question(question)) => {
                    let calls = self.clone();
                    answers.spawn(async move { calls.answer(question).await });
                    continue;
                }
                Err(_) => {
                    let (Some(kind), Some(id)) = (message["type"].as_str(), message["requestId"].as_str()) else {
                        continue;
                    };
                    failure(Some(id), "unsupported", format!("command {kind} not implemented"))
                }
            };
            send(wire, answer).await.ok()?;
        }
    }

    fn follow(&self) -> mpsc::Receiver<Event> {
        self.engine.bus.follow(vec!["server.updated".to_owned()])
    }

    async fn answer(&self, question: Question) -> Value {
        match question {
            Question::ListDirectory { request_id, path, include_files, include_hidden } => {
                let folder = self.place(&path);
                let read = {
                    let folder = folder.clone();
                    move || list(&folder, include_files, include_hidden)
                };
                let entries = match tokio::task::spawn_blocking(read).await {
                    Ok(Ok(entries)) => entries,
                    Ok(Err(error)) => {
                        let code = match error.kind() {
                            std::io::ErrorKind::NotFound => "not_found",
                            std::io::ErrorKind::NotADirectory => "not_a_directory",
                            std::io::ErrorKind::PermissionDenied => "permission_denied",
                            _ => "internal",
                        };
                        return failure(Some(&request_id), code, format!("{}: {error}", folder.display()));
                    }
                    Err(error) => return failure(Some(&request_id), "internal", error.to_string()),
                };
                json!({
                    "type": "listDirectory.response", "requestId": request_id,
                    "path": folder, "parent": folder.parent(), "entries": entries,
                })
            }
            Question::GetFilesystemRoots { request_id } => {
                let home = &self.engine.paths.home;
                let mut answer = json!({
                    "type": "getFilesystemRoots.response", "requestId": request_id,
                    "home": home, "recentCwds": self.recent().await.unwrap_or_default(),
                });
                for (name, folder) in [("desktop", home.join("Desktop")), ("documents", home.join("Documents"))] {
                    if folder.is_dir() {
                        answer[name] = json!(folder);
                    }
                }
                answer
            }
            Question::GetForwardPorts { request_id } => {
                json!({"type": "getForwardPorts.response", "requestId": request_id, "ports": self.ports().await})
            }
        }
    }

    /// The servers that run now, which a device opens on its own `localhost`.
    async fn ports(&self) -> Vec<Value> {
        let running = self.engine.hosting.list().await.into_iter().filter(|server| server["status"] == "running");
        running.map(|one| json!({"port": one["port"], "directory": one["directory"], "name": one["name"]})).collect()
    }

    fn place(&self, path: &str) -> PathBuf {
        let home = &self.engine.paths.home;
        let path = match path.strip_prefix('~') {
            Some("") => home.clone(),
            Some(rest) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
            _ => absolute(path).unwrap_or_else(|_| path.into()),
        };
        crate::project::Location::new(path).directory.into()
    }

    /// The folders of the last sessions, newest first.
    async fn recent(&self) -> Result<Vec<Value>> {
        let folders = self.engine.sessions.folders().await?;
        let there = folders.into_iter().filter(|(folder, _)| Path::new(folder).is_dir()).take(MAX_RECENT);
        let shown = there.map(|(folder, time)| {
            let time = DateTime::from_timestamp_millis(time).context("not a time")?;
            Ok(json!({"path": folder, "lastUsedAt": time.to_rfc3339_opts(SecondsFormat::Millis, true)}))
        });
        shown.collect()
    }
}

/// What is in a folder: folders first.
fn list(folder: &Path, files: bool, hidden: bool) -> std::io::Result<Vec<Value>> {
    let mut found = BTreeMap::<_, Vec<_>>::new();
    for entry in folder.read_dir()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_file = !entry.file_type()?.is_dir();
        if (files || !is_file) && (hidden || !name.starts_with('.')) {
            found.entry(is_file).or_default().push(name);
        }
    }
    let mut entries = vec![];
    for (is_file, mut names) in found {
        names.sort_by(|a, b| by_name(a, b));
        let kind = if is_file { "file" } else { "directory" };
        entries.extend(names.iter().map(|name| json!({"name": name, "path": folder.join(name), "kind": kind})));
    }
    Ok(entries)
}

/// The next event, or never one if nobody asked for them.
async fn next(events: &mut Option<mpsc::Receiver<Event>>) -> Option<Event> {
    match events {
        Some(events) => events.recv().await,
        None => std::future::pending().await,
    }
}

async fn send(wire: &mut Wire, message: Value) -> std::io::Result<()> {
    wire.send(Bytes::from(message.to_string())).await
}

/// Says a last thing and waits until it has arrived.
async fn farewell(mut wire: Wire, message: Value) {
    let (_, mut stream) = match send(&mut wire, message).await {
        Ok(()) => wire.into_inner().into_inner(),
        Err(_) => return,
    };
    if stream.finish().is_ok() {
        let _ = timeout(FAREWELL, stream.stopped()).await;
    }
}

fn failure(request: Option<&str>, code: &str, message: String) -> Value {
    let mut error = json!({"type": "error", "code": code, "message": message});
    if let Some(id) = request {
        error["requestId"] = id.into();
    }
    error
}

fn unauthenticated(refusal: Refusal) -> Value {
    let mut error = failure(None, "unauthenticated", format!("credential refused: {}", refusal.name()));
    error["reason"] = refusal.name().into();
    error
}

/// While the version starts with 0, the second number has to be the same.
fn is_compatible(version: &str) -> bool {
    let is_whole = version.split('.').count() == 3 && version.split('.').all(|part| part.parse::<u32>().is_ok());
    is_whole && version.rsplit_once('.').map(|(start, _)| start) == VERSION.rsplit_once('.').map(|(start, _)| start)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        for version in ["0.5.0", "0.5.12"] {
            assert!(is_compatible(version), "{version}");
        }
        for version in ["0.4.0", "0.6.0", "1.5.0", "0.5", "0.5.0-beta.1", "", "0.5.x"] {
            assert!(!is_compatible(version), "{version}");
        }
    }

    #[test]
    fn a_folder() {
        let folder = std::env::temp_dir().join(crate::id::ascending("list"));
        for name in ["b", "A", ".git"] {
            std::fs::create_dir_all(folder.join(name)).unwrap();
        }
        std::fs::write(folder.join("a.txt"), "").unwrap();
        let names = |files, hidden| -> Vec<_> {
            let entries = list(&folder, files, hidden).unwrap();
            entries.iter().map(|entry| entry["name"].as_str().unwrap().to_owned()).collect()
        };
        assert_eq!(names(false, false), ["A", "b"]);
        assert_eq!(names(true, true), [".git", "A", "b", "a.txt"]);
        assert_eq!(list(&folder.join("a.txt"), true, true).unwrap_err().kind(), std::io::ErrorKind::NotADirectory);
        std::fs::remove_dir_all(folder).unwrap();
    }
}
