//! Messages, the inbox, and what the agent waits for.

use std::collections::HashMap;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{self, Flag, Id, Item, Message, Owner, Query};
use crate::attachment::Named;
use crate::error::{Error, Result};
use crate::form::{Answer, New, Settled};
use crate::permission::Decision;
use crate::run::{Extras, Interrupted, MentionedAgent, NamedSkill, Note, Send};
use crate::session::inbox::{self, Delivery};
use crate::session::list::up_to_200;
use crate::session::message::{self, Cursor, Direction, Order};
use crate::session::{MessageId, Metadata};

const PAGE: i64 = 50;

pub async fn prompt(State(app): super::State, Id(id): Id, input::Json(send): input::Json<Send>) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.send(&id, send).await?})))
}

#[derive(Deserialize)]
pub struct Interrupt {
    resume: Option<Flag>,
}

pub async fn interrupt(
    State(app): super::State,
    Id(id): Id,
    Query(query): Query<Interrupt>,
) -> Result<Json<Interrupted>> {
    Ok(Json(app.engine.interrupt(&id, query.resume == Some(Flag::True)).await?))
}

pub async fn active(State(app): super::State) -> Json<Value> {
    Json(json!({"data": app.engine.active()}))
}

pub async fn wait(State(app): super::State, Id(id): Id) -> Result<StatusCode> {
    app.engine.wait(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Messages {
    order: Option<Order>,
    #[serde(default, deserialize_with = "up_to_200")]
    limit: Option<i64>,
    cursor: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

pub async fn messages(State(app): super::State, Id(id): Id, Query(query): Query<Messages>) -> Result<Json<Value>> {
    let cursor = match query.cursor.filter(|cursor| !cursor.is_empty()) {
        Some(_) if query.order.is_some() => {
            return Err(Error::Cursor("Cursor cannot be combined with order"));
        }
        Some(cursor) => {
            let bad = || Error::Cursor("Invalid cursor");
            let json = BASE64_URL_SAFE_NO_PAD.decode(cursor.trim_end_matches('=')).map_err(|_| bad())?;
            Some(serde_json::from_slice::<Cursor>(&json).map_err(|_| bad())?)
        }
        None => None,
    };
    let order = cursor.as_ref().map(|cursor| cursor.order).or(query.order).unwrap_or(Order::Desc);
    let limit = query.limit.unwrap_or(PAGE);
    app.sessions.get(&id).await?;
    let read =
        move |db: &rusqlite::Connection| message::page(db, &id, order, limit, query.kind.as_deref(), cursor.as_ref());
    let messages = app.engine.db.read(read).await?;
    let around = |message: Option<&Value>, direction| -> Result<Option<String>> {
        let Some(id) = message.and_then(|message| message["id"].as_str()) else { return Ok(None) };
        let cursor = Cursor { id: id.to_owned(), order, direction };
        Ok(Some(BASE64_URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor)?)))
    };
    let mut neighbours = serde_json::Map::new();
    if let Some(previous) = around(messages.first(), Direction::Previous)? {
        neighbours.insert("previous".to_owned(), previous.into());
    }
    if let Some(next) = around(messages.last(), Direction::Next)? {
        neighbours.insert("next".to_owned(), next.into());
    }
    Ok(Json(json!({"data": messages, "cursor": neighbours})))
}

/// What the model has in front of it.
pub async fn context(State(app): super::State, Id(id): Id) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    Ok(Json(json!({"data": app.engine.db.read(move |db| message::current(db, &id)).await?})))
}

pub async fn message(State(app): super::State, Id(id): Id, Message(message): Message) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    let message = app.engine.db.read(move |db| message::shown(db, &id, &message)).await?;
    Ok(Json(json!({"data": message})))
}

pub async fn inbox(State(app): super::State, Id(id): Id) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    Ok(Json(json!({"data": app.engine.db.read(move |db| inbox::list(db, &id)).await?})))
}

pub async fn withdraw(State(app): super::State, Id(id): Id, Message(message): Message) -> Result<StatusCode> {
    app.engine.withdraw(&id, message).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Redeliver {
    delivery: Delivery,
}

pub async fn redeliver(
    State(app): super::State,
    Id(id): Id,
    Message(message): Message,
    input::Json(body): input::Json<Redeliver>,
) -> Result<StatusCode> {
    app.engine.redeliver(&id, message, body.delivery).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn permissions(State(app): super::State, Id(id): Id) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    Ok(Json(json!({"data": app.engine.permissions.list(&id)})))
}

pub async fn permission(State(app): super::State, Id(id): Id, Item(request): Item) -> Result<Json<Value>> {
    app.sessions.get(&id).await?;
    Ok(Json(json!({"data": app.engine.permissions.find(&id, &request)?})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Reply {
    decision: Decision,
    message: Option<String>,
}

pub async fn reply(
    State(app): super::State,
    Id(id): Id,
    Item(request): Item,
    input::Json(reply): input::Json<Reply>,
) -> Result<StatusCode> {
    app.sessions.get(&id).await?;
    app.engine.permissions.reply(&id, &request, reply.decision, reply.message).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn forms(State(app): super::State, owner: Owner) -> Json<Value> {
    Json(json!({"data": app.engine.forms.list(Some(&owner.id), owner.folder.as_ref())}))
}

pub async fn create_form(
    State(app): super::State,
    Owner { id, folder }: Owner,
    input::Json(new): input::Json<New>,
) -> Result<Json<Value>> {
    let location = match folder {
        Some(folder) => folder,
        None => app.engine.log(&id).await?.location,
    };
    Ok(Json(json!({"data": app.engine.forms.create(&id, location, new)?})))
}

pub async fn form(State(app): super::State, Owner { id, .. }: Owner, Item(form): Item) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.forms.find(&id, &form)?})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Filled {
    answer: Answer,
}

pub async fn answer_form(
    State(app): super::State,
    Owner { id, .. }: Owner,
    Item(form): Item,
    input::Json(filled): input::Json<Filled>,
) -> Result<StatusCode> {
    app.engine.forms.reply(&id, &form, Settled::Answer(filled.answer))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Dismissal {
    message: Option<String>,
}

pub async fn dismiss_form(
    State(app): super::State,
    Owner { id, .. }: Owner,
    Item(form): Item,
    input::Query(dismissal): input::Query<Dismissal>,
) -> Result<StatusCode> {
    app.engine.forms.reply(&id, &form, Settled::Dismissed(dismissal.message))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Command {
    name: String,
    text: String,
    files: Option<Vec<Named>>,
    agents: Option<Vec<MentionedAgent>>,
    skills: Option<Vec<NamedSkill>>,
    delivery: Option<Delivery>,
}

pub async fn command(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Command>,
) -> Result<StatusCode> {
    let extras = Extras {
        files: body.files.unwrap_or_default(),
        agents: body.agents.unwrap_or_default(),
        skills: body.skills.unwrap_or_default(),
    };
    app.engine.run_slash(&id, &body.name, &body.text, extras, body.delivery.unwrap_or(Delivery::Steer)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct UsersCommand {
    id: Option<MessageId>,
    command: String,
}

pub async fn shell(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<UsersCommand>,
) -> Result<StatusCode> {
    app.engine.run_command(&id, body.id.map(|id| id.0), body.command).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn background(State(app): super::State, Id(id): Id) -> Result<StatusCode> {
    app.engine.move_to_background(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Synthetic {
    id: Option<MessageId>,
    text: String,
    description: Option<String>,
    metadata: Option<Metadata>,
    delivery: Option<Delivery>,
    resume: Option<bool>,
}

pub async fn synthetic(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Synthetic>,
) -> Result<Json<Value>> {
    let log = app.engine.log(&id).await?;
    let note = Note {
        id: body.id.map(|id| id.0),
        text: body.text,
        description: body.description,
        metadata: body.metadata.map(serde_json::to_value).transpose()?,
        delivery: body.delivery.unwrap_or(Delivery::Steer),
    };
    Ok(Json(json!({"data": app.engine.add_note(&log, note, body.resume != Some(false)).await?})))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Environment {
    variables: HashMap<String, String>,
}

pub async fn environment(
    State(app): super::State,
    Id(id): Id,
    input::Json(body): input::Json<Environment>,
) -> Result<StatusCode> {
    app.engine.set_environment(&id, body.variables.into_iter().collect()).await?;
    Ok(StatusCode::NO_CONTENT)
}
