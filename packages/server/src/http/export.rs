//! Whole conversations, for keeping or for showing to others.

use axum::Json;
use axum::extract::State;
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{Flag, Id, Query};
use crate::error::Result;
use crate::session::message;

#[derive(Deserialize)]
pub struct Wish {
    /// Leaves out everything that tells what the conversation is about.
    sanitize: Option<Flag>,
}

pub async fn export(State(app): super::State, Id(id): Id, Query(wish): Query<Wish>) -> Result<Json<Value>> {
    let mut info = serde_json::to_value(app.sessions.get(&id).await?)?;
    let mut messages = app.engine.db.read(move |db| message::since(db, &id, 0)).await?;
    messages.retain(|(_, message)| message::is_settled(message));
    let mut messages: Vec<_> = messages.into_iter().map(|(_, message)| message).collect();
    if wish.sanitize == Some(Flag::True) {
        redact_session(&mut info);
        messages.iter_mut().for_each(redact_message);
    }
    Ok(Json(json!({"data": {"info": info, "messages": messages}})))
}

/// Puts a note in the place of a text, if there is one.
fn redact(value: &mut Value, field: &str, kind: &str, id: &str) {
    if let Some(Value::String(text)) = value.get_mut(field)
        && !text.trim().is_empty()
    {
        *text = format!("[redacted:{kind}:{id}]");
    }
}

/// The same for structured data. `even_empty` also hides that there was nothing.
fn redact_object(value: &mut Value, field: &str, kind: &str, id: &str, even_empty: bool) {
    if let Some(Value::Object(fields)) = value.get_mut(field)
        && (even_empty || !fields.is_empty())
    {
        value[field] = json!({"redacted": format!("{kind}:{id}")});
    }
}

fn items<'a>(value: &'a mut Value, field: &str) -> impl Iterator<Item = (String, &'a mut Value)> {
    let items = value.get_mut(field).and_then(Value::as_array_mut).into_iter().flatten();
    items.enumerate().map(|(index, item)| (index.to_string(), item))
}

fn redact_session(info: &mut Value) {
    let id = info["id"].as_str().unwrap_or_default().to_owned();
    redact(info, "title", "session-title", &id);
    redact_object(info, "metadata", "session-metadata", &id, false);
    if let Some(location) = info.get_mut("location") {
        redact(location, "directory", "session-directory", &id);
        location["directory"] = format!("/{}", location["directory"].as_str().unwrap_or_default()).into();
    }
    if let Some(revert) = info.get_mut("revert") {
        for (index, file) in items(revert, "files") {
            redact(file, "file", "revert-file", &index);
            redact(file, "patch", "revert-patch", &index);
        }
    }
}

fn redact_message(message: &mut Value) {
    let id = message["id"].as_str().unwrap_or_default().to_owned();
    let kind = message["type"].as_str().unwrap_or_default().to_owned();
    redact_object(message, "metadata", "message-metadata", &id, false);
    match kind.as_str() {
        "user" => redact_question(message, &id),
        "assistant" => items(message, "content").for_each(|(_, part)| redact_part(part, &id)),
        "synthetic" => {
            redact(message, "text", "synthetic", &id);
            redact(message, "description", "synthetic-description", &id);
        }
        "system" | "skill" => redact(message, "text", &kind, &id),
        "shell" => {
            redact(message, "command", "shell-command", &id);
            if let Some(output) = message.get_mut("output") {
                redact(output, "output", "shell-output", &id);
            }
        }
        "compaction" if message["status"] != "failed" => {
            redact(message, "summary", "compaction-summary", &id);
            redact_object(message, "native", "compaction-native", &id, false);
        }
        _ => {}
    }
}

fn redact_question(message: &mut Value, id: &str) {
    redact(message, "text", "text", id);
    let mention = |item: &mut Value, kind: &str, index: &str| {
        if let Some(mention) = item.get_mut("mention") {
            redact(mention, "text", kind, index);
        }
    };
    for (index, file) in items(message, "files") {
        file["data"] = "".into();
        file["source"] = json!({"type": "inline"});
        redact(file, "name", "file-name", &index);
        redact(file, "description", "file-description", &index);
        mention(file, "file-mention", &index);
    }
    for (index, agent) in items(message, "agents") {
        redact(agent, "name", "agent-name", &index);
        mention(agent, "agent-mention", &index);
    }
    for (index, skill) in items(message, "skills") {
        redact(skill, "name", "skill-name", &index);
        redact(skill, "text", "skill", &index);
        mention(skill, "skill-mention", &index);
    }
}

fn redact_part(part: &mut Value, id: &str) {
    let kind = part["type"].as_str().unwrap_or_default().to_owned();
    redact_object(part, "native", &format!("{kind}-native"), id, true);
    if kind != "tool" {
        return redact(part, "text", &kind, id);
    }
    let Some(state) = part.get_mut("state") else { return };
    // The arguments are a text as long as the model still writes them.
    redact(state, "input", "tool-input", id);
    redact_object(state, "input", "tool-input", id, true);
    redact_object(state, "metadata", "tool-metadata", id, true);
    for (_, item) in items(state, "content") {
        redact(item, "text", "tool-output", id);
        redact(item, "uri", "tool-file-uri", id);
        redact(item, "name", "tool-file-name", id);
    }
}
