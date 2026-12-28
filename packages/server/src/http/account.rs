//! Models, their providers, and the accounts for them.

use anyhow::Context;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

use super::App;
use super::input::{self, Attempt, Here, Item};
use super::place::at;
use crate::account::method::Method;
use crate::account::store::Secret;
use crate::account::{Integration, in_order};
use crate::config::{Entry, Patch};
use crate::error::{Error, Result};
use crate::model::Catalog;
use crate::model::custom::{Custom, is_custom};
use crate::project::Location;
use crate::websearch;

async fn catalog(app: &App, location: &Location) -> Result<Catalog> {
    let entries = app.config.entries(&location.directory).await?;
    app.engine.models.catalog(&entries).await
}

pub async fn models(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let models = catalog(&app, &location).await?.models();
    Ok(at(&location, serde_json::to_value(models)?))
}

pub async fn usual_model(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let model = catalog(&app, &location).await?.usual();
    Ok(at(&location, serde_json::to_value(model)?))
}

pub async fn providers(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let providers = catalog(&app, &location).await?.providers();
    let shown = providers.iter().map(|ready| serde_json::to_value(&ready.provider));
    Ok(at(&location, shown.collect::<Result<Vec<_>, _>>()?))
}

pub async fn provider(State(app): super::State, Here(location): Here, Item(id): Item) -> Result<Json<Value>> {
    let found = catalog(&app, &location).await?.known(&id).ok_or(Error::ProviderNotFound(id))?;
    Ok(at(&location, serde_json::to_value(&found.provider)?))
}

/// Whether a provider goes into the user's Thinkite account. One stays where it is when it changes. A new one goes in if
/// other devices can reach it.
fn shares(app: &App, id: &str, custom: &Custom) -> bool {
    if app.sharing.provides(id) {
        return true;
    }
    let is_new = !(app.sharing.uses_own(id) && app.config.endpoints().contains_key(id));
    app.sharing.keys().is_some() && is_custom(id) && is_new && !custom.is_here()
}

/// Adds a provider by its address, or changes one that was added this way.
pub async fn save_provider(
    State(app): super::State,
    Item(id): Item,
    input::Json(custom): input::Json<Custom>,
) -> Result<StatusCode> {
    let models = &app.engine.models;
    let accounts = models.accounts.all();
    let stored = accounts.iter().find(|account| account.integration == id).and_then(|account| match &account.secret {
        Secret::Key { key } => Some(key.as_str()),
        _ => None,
    });
    let new = custom.key.as_deref().map(str::trim).filter(|key| !key.is_empty());
    let settings = custom.settings(&models.client, new.or(stored)).await?;
    if shares(&app, &id, &custom) {
        let saved = Custom::read(&settings).context("the new settings do not fit")?;
        models.accounts.share_endpoint(&id, &saved, new).await?;
        return Ok(StatusCode::NO_CONTENT);
    }
    app.config.update(&Patch::provider(&id, Some(settings)))?;
    app.sharing.use_own(&id)?;
    if let Some(key) = new {
        models.accounts.create(&id, custom.name.trim(), None, Secret::Key { key: key.to_owned() }).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// What was saved for a provider, except its key.
pub async fn saved_provider(State(app): super::State, Here(location): Here, Item(id): Item) -> Result<Json<Value>> {
    if let Some(shared) = app.sharing.endpoints().get(&id) {
        let mut shown = json!(shared);
        shown["isShared"] = true.into();
        return Ok(Json(shown));
    }
    let entries = app.config.entries(&location.directory).await?;
    let mut saved = entries.iter().rev().filter_map(|entry| match entry {
        Entry::Document { info, .. } => Custom::read(info.providers.as_ref()?.get(&id)?),
        Entry::Directory { .. } => None,
    });
    saved.next().map(|saved| Json(json!(saved))).ok_or(Error::ProviderNotFound(id))
}

pub async fn remove_provider(State(app): super::State, Item(id): Item) -> Result<StatusCode> {
    let accounts = &app.engine.models.accounts;
    if app.sharing.provides(&id) {
        accounts.remove_shared_endpoint(&id).await?;
        return Ok(StatusCode::NO_CONTENT);
    }
    app.config.update(&Patch::provider(&id, None))?;
    if let Some(account) = accounts.all().iter().find(|account| account.integration == id) {
        accounts.remove(account.id.clone()).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Everything one can have an account for.
async fn all(app: &App, location: &Location) -> Result<Vec<Integration>> {
    let mut all = catalog(app, location).await?.integrations();
    for one in websearch::integrations() {
        if !all.iter().any(|known| known.id == one.id) {
            all.push(one);
        }
    }
    all.extend(app.engine.servers.at(location).await?.integrations());
    Ok(all)
}

async fn integration(app: &App, location: &Location, id: String) -> Result<Integration> {
    let found = all(app, location).await?.into_iter().find(|integration| integration.id == id);
    found.ok_or(Error::IntegrationNotFound(id))
}

pub async fn integrations(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let all = in_order(all(&app, &location).await?);
    let known = app.engine.models.accounts.all();
    Ok(at(&location, all.iter().map(|integration| integration.shown(&known)).collect::<Vec<_>>()))
}

pub async fn one_integration(State(app): super::State, Here(location): Here, Item(id): Item) -> Result<Json<Value>> {
    let known = app.engine.models.accounts.all();
    Ok(at(&location, integration(&app, &location, id).await?.shown(&known)))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Key {
    key: String,
    label: Option<String>,
}

pub async fn connect_key(
    State(app): super::State,
    Here(location): Here,
    Item(id): Item,
    input::Json(given): input::Json<Key>,
) -> Result<StatusCode> {
    let integration = integration(&app, &location, id).await?;
    integration.connect_key(&app.engine.models.accounts, given.key, given.label).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Login {
    #[serde(rename = "methodID")]
    method: String,
}

/// Starts to log in with a browser. The answer says where to go.
pub async fn connect_oauth(
    State(app): super::State,
    Here(location): Here,
    Item(id): Item,
    input::Json(login): input::Json<Login>,
) -> Result<Json<Value>> {
    let integration = integration(&app, &location, id).await?;
    if !integration.methods.iter().any(|method| matches!(method, Method::OAuth { id, .. } if *id == login.method)) {
        return Err(Error::MethodNotFound { integration: integration.id, method: login.method });
    }
    let place = app.engine.servers.at(&location).await?;
    Ok(at(&location, app.engine.servers.log_in(&place, &integration.id).await?))
}

pub async fn oauth_attempt(
    State(app): super::State,
    Here(location): Here,
    Attempt { integration, id }: Attempt,
) -> Result<Json<Value>> {
    Ok(at(&location, app.engine.servers.logins.status(&integration, &id)?))
}

pub async fn cancel_oauth(State(app): super::State, Attempt { integration, id }: Attempt) -> StatusCode {
    app.engine.servers.logins.cancel(&integration, &id);
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Code {
    code: Option<String>,
}

pub async fn complete_oauth(
    State(app): super::State,
    Attempt { integration, id }: Attempt,
    input::Json(given): input::Json<Code>,
) -> Result<StatusCode> {
    app.engine.servers.logins.complete(&integration, &id, given.code).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove(State(app): super::State, Item(id): Item) -> Result<StatusCode> {
    app.engine.models.accounts.remove(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn search_providers(State(app): super::State, Here(location): Here) -> Json<Value> {
    at(&location, json!(app.engine.search.providers()))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Search {
    query: String,
    #[serde(rename = "providerID")]
    provider: Option<String>,
}

pub async fn search(
    State(app): super::State,
    Here(location): Here,
    input::Json(wanted): input::Json<Search>,
) -> Result<Json<Value>> {
    let entries = app.config.entries(&location.directory).await?;
    let search = &app.engine.search;
    let choice = search.choice(&entries).await?;
    let found = search.search(&wanted.query, wanted.provider.as_deref(), choice, None, &|_| Box::pin(async {})).await?;
    Ok(at(&location, json!(found)))
}
