//! Tool servers: what they offer, switching them, and those inside a client.

use axum::Json;
use axum::extract::{State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{self, Here, Item, Query};
use super::place::at;
use super::sites::may_connect;
use crate::error::{Error, Result};
use crate::mcp::{attend, config};

/// The longest message of a client, in bytes.
const MAX_MESSAGE: usize = 16 * 1024 * 1024;

pub async fn list(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let place = app.engine.servers.at(&location).await?;
    Ok(at(&location, place.shown()))
}

pub async fn resources(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let place = app.engine.servers.at(&location).await?;
    Ok(at(&location, json!(place.resources(None).await)))
}

pub async fn connect(State(app): super::State, Here(location): Here, Item(name): Item) -> Result<StatusCode> {
    app.engine.servers.at(&location).await?.connect(&name).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn disconnect(State(app): super::State, Here(location): Here, Item(name): Item) -> Result<StatusCode> {
    app.engine.servers.at(&location).await?.disconnect(&name).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Switch {
    disabled: bool,
}

/// Switches a server on or off for good, in the settings file that has it.
pub async fn switch(
    State(app): super::State,
    Here(location): Here,
    Item(name): Item,
    input::Json(Switch { disabled }): input::Json<Switch>,
) -> Result<StatusCode> {
    let entries = app.config.entries(&location.directory).await?;
    let file = config::file_of(&entries, &name).ok_or_else(|| Error::ToolServerNotFound(name.clone()))?;
    let file = file.ok_or_else(|| Error::Invalid {
        message: format!("{name} comes from THINKITE_CONFIG_CONTENT and can only be switched there."),
        kind: None,
        field: None,
    })?;
    app.config.switch_server(file, &name, !disabled)?;
    // The answer comes when the new settings are in effect.
    app.engine.servers.at(&location).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Name {
    name: String,
}

/// The client offers tools of its own over this connection.
pub async fn client(
    State(app): super::State,
    Here(location): Here,
    Query(Name { name }): Query<Name>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    if !may_connect(&headers) {
        return Ok(StatusCode::FORBIDDEN.into_response());
    }
    let place = app.engine.servers.at(&location).await?;
    let upgrade = upgrade.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE);
    Ok(upgrade.on_upgrade(|socket| async move { attend(socket, &place, &name).await }))
}
