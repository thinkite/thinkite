//! Takes in a whole conversation that was exported before, by this server or by opencode. What only other versions of
//! opencode understand is refused, because it would get lost without anybody noticing.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, to_value};

use super::change::{Created, record};
use super::message::{self, Message, is_settled};
use super::{AgentId, Boundary, Change, Metadata, Model, Rules, Session, SessionId, Sessions, Tokens, find, get, slug};
use crate::db::Write;
use crate::error::{Error, Result};
use crate::id;
use crate::project::{Location, relative};

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct Import {
    info: Info,
    messages: Vec<Value>,
    location: Option<Location>,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "Session.Info")]
struct Info {
    id: SessionId,
    #[serde(rename = "parentID")]
    parent: Option<SessionId>,
    fork: Option<Fork>,
    agent: Option<AgentId>,
    model: Option<Model>,
    cost: f64,
    tokens: Tokens,
    outcome: Option<Outcome>,
    time: Times,
    title: Option<String>,
    metadata: Option<Metadata>,
    permissions: Option<Rules>,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
struct Fork {
    #[serde(rename = "sessionID")]
    session: SessionId,
    boundary: Boundary,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Succeeded,
    Failed,
    Interrupted,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
struct Times {
    created: i64,
    busy: Option<i64>,
    idle: Option<i64>,
    viewed: Option<i64>,
    archived: Option<i64>,
}

/// A message, ready to be stored.
struct Line {
    id: String,
    kind: String,
    created: i64,
    data: Value,
}

impl Line {
    fn read(mut message: Value) -> Result<Self> {
        let refuse = |what: &str| Error::Refused(format!("Expected Session.Message.Info: {what}"));
        let kind = message["type"].as_str().unwrap_or_default().to_owned();
        if let Some(what) = foreign(&kind, &message) {
            return Err(refuse(&format!("this server cannot read {what}")));
        }
        let known: Message = serde_json::from_value(message.clone()).map_err(|error| refuse(&error.to_string()))?;
        if matches!(known, Message::Other) && !["agent-switched", "idle"].contains(&&*kind) {
            return Err(refuse(&format!("unknown type {kind:?}")));
        }
        if let Some(name) = missing(&kind, &message) {
            return Err(refuse(&format!("{kind} without {name}")));
        }
        let created = message["time"]["created"].as_i64().ok_or_else(|| refuse("missing time"))?;
        let fields = message.as_object_mut().ok_or_else(|| refuse("not an object"))?;
        fields.shift_remove("type");
        let id = fields.shift_remove("id");
        let id = id.as_ref().and_then(Value::as_str).filter(|id| id.starts_with("msg_"));
        let id = id.ok_or_else(|| refuse("missing ID"))?.to_owned();
        Ok(Self { id, kind, created, data: message })
    }
}

/// What a message has that this server would leave out.
fn foreign(kind: &str, message: &Value) -> Option<String> {
    fn list(value: Option<&Value>) -> impl Iterator<Item = &Value> {
        value.and_then(Value::as_array).into_iter().flatten()
    }
    let field = |value: &Value, names: &[&str]| {
        let name = names.iter().find(|name| value.get(name).is_some())?;
        Some(format!("{name:?}, which older versions of opencode wrote"))
    };
    let stored = |file: &Value| {
        let uri = file["uri"].as_str().filter(|uri| uri.starts_with("media:"))?;
        Some(format!("a file that is not in the message ({uri})"))
    };
    match kind {
        "user" => list(message.get("files")).find_map(stored),
        "assistant" => field(message, &["providerState"]).or_else(|| {
            list(message.get("content")).find_map(|part| match part["type"].as_str() {
                Some("tool") => field(part, &["providerState", "providerResultState"])
                    .or_else(|| list(part.pointer("/state/content")).find_map(stored)),
                _ => field(part, &["state"]),
            })
        }),
        "compaction" if message["native"].get("messages").is_some() => {
            Some("a summary that only the model of its provider understands".to_owned())
        }
        "compaction" => field(message, &["providerState", "providerContext", "recent"]),
        "shell" if message["metadata"]["background"] != true => {
            Some("a command that no note tells the model about, as older versions of opencode kept them".to_owned())
        }
        _ => None,
    }
}

/// What every message of this kind has, but this one lacks. Reading a stored message is less strict.
fn missing(kind: &str, message: &Value) -> Option<&'static str> {
    let text = |name| message[name].is_string();
    let one_of = |name, values: &[&str]| message[name].as_str().is_some_and(|value| values.contains(&value));
    let known = match kind {
        "user" => [("text", text("text"))].to_vec(),
        "agent-switched" => [("agent", text("agent"))].to_vec(),
        "idle" => [("outcome", one_of("outcome", &["succeeded", "failed", "interrupted"]))].to_vec(),
        "assistant" => [("content", message["content"].is_array())].to_vec(),
        "compaction" => {
            let result = if message["status"] == "failed" { "error" } else { "summary" };
            vec![
                ("status", one_of("status", &["running", "completed", "failed"])),
                ("reason", one_of("reason", &["auto", "manual"])),
                (result, message.get(result).is_some_and(|value| !value.is_null())),
            ]
        }
        _ => vec![],
    };
    known.into_iter().find_map(|(name, is_there)| (!is_there).then_some(name))
}

impl Sessions {
    /// Makes a session with the ID and the messages of `import`, in its folder or in `here`.
    pub async fn import(&self, import: Import, here: Location) -> Result<Session> {
        let Import { info, messages, location } = import;
        let read = |message: Value| {
            let settled = is_settled(&message);
            Line::read(message).map(|line| settled.then_some(line))
        };
        let lines = messages.into_iter().filter_map(|message| read(message).transpose()).collect::<Result<Vec<_>>>()?;
        let location = location.map_or(here, |location| Location::new(location.directory));
        let project = self.projects.resolve(&location.directory).await?;
        let created = Created {
            slug: slug(),
            version: self.version,
            subpath: relative(&project.directory, Path::new(&location.directory)),
            project: project.id,
            parent: info.parent.map(|parent| parent.0),
            location,
            title: info.title,
            agent: info.agent,
            metadata: info.metadata,
            permissions: info.permissions,
            model: info.model,
        };
        let id = info.id.0;
        let change = move |write: &mut Write| {
            let conflict = |what: &str| Error::Conflict { message: format!("{what}: {id}"), resource: id.clone() };
            if find(write, &id)?.is_some() {
                return Err(conflict("Session already exists"));
            }
            let mut ids = HashSet::new();
            for line in &lines {
                if !ids.insert(&line.id) || message::exists(write, &line.id)? {
                    return Err(conflict("Session messages already exist"));
                }
            }
            if let Some(parent) = &created.parent {
                get(write, parent)?;
            }
            record(write, &id, Some(created.location.clone()), Change::Created(Box::new(created)))?;
            for (seq, line) in (1..).zip(&lines) {
                message::add(write, &id, &line.id, &line.kind, seq, line.created, &line.data)?;
            }
            write.skip(&id, lines.len())?;
            let (fork, boundary) = info.fork.map(|fork| (fork.session.0, fork.boundary)).unzip();
            let (tokens, time) = (info.tokens, info.time);
            // Nothing can have happened after the last work came to an end.
            let before_rest = |at: Option<i64>| at.zip(time.idle).map(|(at, idle)| at.min(idle));
            let outcome = info.outcome.filter(|_| time.idle.is_some()).map(to_value).transpose()?;
            write.execute(
                "UPDATE session_v2 SET fork_session_id = ?2, fork_boundary = ?3, cost = ?4, tokens_input = ?5,
                     tokens_output = ?6, tokens_reasoning = ?7, tokens_cache_read = ?8, tokens_cache_write = ?9,
                     time_created = ?10, time_updated = ?11, time_busy = ?12, time_idle = ?13, time_viewed = ?14,
                     idle_outcome = ?15, time_archived = ?16
                 WHERE id = ?1",
                params![
                    id,
                    fork,
                    boundary.map(|boundary| to_value(&boundary)).transpose()?,
                    info.cost,
                    tokens.input,
                    tokens.output,
                    tokens.reasoning,
                    tokens.cache.read,
                    tokens.cache.write,
                    time.created,
                    id::now(),
                    before_rest(time.busy),
                    time.idle,
                    before_rest(time.viewed),
                    outcome.as_ref().and_then(Value::as_str),
                    time.archived,
                ],
            )?;
            get(write, &id)
        };
        self.db.write(change).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn what_only_others_understand_is_refused() {
        let hidden = format!("media:{}", "a".repeat(64));
        let answer = |part: Value| json!({"type": "assistant", "content": [part]});
        let file = json!({"type": "file", "uri": hidden, "mime": "image/png"});
        let foreign_ones = [
            json!({"type": "user", "text": "", "files": [{"uri": hidden, "mime": "image/png"}]}),
            json!({"type": "assistant", "content": [], "providerState": {}}),
            answer(json!({"type": "text", "text": "", "state": {"a": 1}})),
            answer(json!({"type": "tool", "providerResultState": {"a": 1}})),
            answer(json!({"type": "tool", "state": {"status": "completed", "content": [file]}})),
            json!({"type": "compaction", "summary": "", "recent": "[User]: hi"}),
            json!({"type": "compaction", "summary": "", "native": {"messages": []}}),
            json!({"type": "shell", "command": "ls", "output": {"output": "a"}}),
        ];
        for mut message in foreign_ones {
            message["id"] = "msg_1".into();
            message["time"] = json!({"created": 1});
            let refused = Line::read(message.clone()).err().map(|error| error.to_string()).unwrap_or_default();
            assert!(refused.contains("cannot read"), "{message}: {refused}");
        }
        let own = [
            json!({"type": "user", "text": "", "files": [{"uri": "file:///a", "mime": "image/png"}]}),
            answer(json!({"type": "tool", "native": {}, "state": {"status": "completed", "content": []}})),
            json!({"type": "shell", "command": "ls", "metadata": {"background": true}}),
        ];
        for message in own {
            assert_eq!(foreign(message["type"].as_str().unwrap(), &message), None);
        }
    }
}
