//! What can be done with a conversation as a whole: go back, go on elsewhere, sum it up, ask about it.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{self, Id, Item, Query};
use crate::attachment::Named;
use crate::error::{Error, Result};
use crate::run::{Extras, NamedSkill};
use crate::session::MessageId;
use crate::session::inbox::Delivery;
use crate::session::instruction;
use crate::session::list::natural;

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Fork {
    before: Option<MessageId>,
}

pub async fn fork(State(app): super::State, Id(id): Id, input::Json(body): input::Json<Fork>) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.fork(&id, body.before.map(|id| id.0)).await?})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Move {
    directory: String,
    delivery: Option<Delivery>,
}

pub async fn relocate(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Move>,
) -> Result<StatusCode> {
    app.engine.relocate(&id, &body.directory, body.delivery.unwrap_or(Delivery::Steer)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Compact {
    id: Option<MessageId>,
    delivery: Option<Delivery>,
}

pub async fn compact(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Compact>,
) -> Result<Json<Value>> {
    let waiting = app.engine.compact(&id, body.id.map(|id| id.0), body.delivery.unwrap_or(Delivery::Steer)).await?;
    Ok(Json(json!({"data": waiting})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Stage {
    #[serde(rename = "messageID")]
    message: MessageId,
    /// Whether the files go back too. They do unless told otherwise.
    files: Option<bool>,
}

pub async fn stage(State(app): super::State, Id(id): Id, input::Json(body): input::Json<Stage>) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.stage(&id, body.message.0, body.files != Some(false)).await?})))
}

pub async fn unstage(State(app): super::State, Id(id): Id) -> Result<StatusCode> {
    app.engine.unstage(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn commit(State(app): super::State, Id(id): Id) -> Result<StatusCode> {
    app.engine.commit(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Range {
    from: Option<MessageId>,
    to: Option<MessageId>,
    /// Lines around each change. Without it a patch shows the whole file.
    #[serde(default, deserialize_with = "natural")]
    context: Option<i64>,
}

pub async fn diff(State(app): super::State, Id(id): Id, Query(range): Query<Range>) -> Result<Json<Value>> {
    let context = range.context.map(|lines| u32::try_from(lines).unwrap_or(u32::MAX));
    let (from, to) = (range.from.map(|id| id.0), range.to.map(|id| id.0));
    Ok(Json(json!({"data": app.engine.turn_diff(&id, from, to, context).await?})))
}

/// The name of something that a client tells the model beside the conversation.
fn key(key: String) -> Result<String> {
    let first = |letter: char| letter.is_ascii_lowercase() || letter.is_ascii_digit();
    match key.starts_with(first) && key.chars().all(|letter| first(letter) || "._-".contains(letter)) {
        true => Ok(key),
        false => Err(Error::Refused(format!("Not a valid key: {key}"))),
    }
}

pub async fn entries(State(app): super::State, Id(id): Id) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    let entries = app.engine.db.read(move |db| instruction::entries(db, &id)).await?;
    let entries = entries.into_iter().filter(|entry| !entry.removed);
    let entries: Vec<_> = entries.map(|entry| json!({"key": entry.key, "value": entry.value})).collect();
    Ok(Json(json!({"data": entries})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Entry {
    value: Value,
}

pub async fn put_entry(
    State(app): super::State,
    Id(id): Id,
    Item(name): Item,
    input::Json(body): input::Json<Entry>,
) -> Result<StatusCode> {
    let name = key(name)?;
    app.sessions.get(&id).await?;
    app.engine.db.write(move |write| instruction::put_entry(write, &id, &name, &body.value)).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_entry(State(app): super::State, Id(id): Id, Item(name): Item) -> Result<StatusCode> {
    let name = key(name)?;
    app.sessions.get(&id).await?;
    app.engine.db.write(move |write| instruction::remove_entry(write, &id, &name)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Question {
    prompt: String,
    files: Option<Vec<Named>>,
    skills: Option<Vec<NamedSkill>>,
}

pub async fn generate(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Question>,
) -> Result<Json<Value>> {
    let extras =
        Extras { files: body.files.unwrap_or_default(), skills: body.skills.unwrap_or_default(), ..Extras::default() };
    Ok(Json(json!({"data": app.engine.generate(&id, body.prompt, extras).await?})))
}
