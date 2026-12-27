//! What there is in a folder: agents, models, commands that run, and approvals that were kept.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

use super::App;
use super::input::{self, Flag, Here, Item, Query};
use crate::agent::{self, Agent};
use crate::command::{self, Command};
use crate::error::{Error, Result};
use crate::permission::ChangeSaved;
use crate::project::Location;
use crate::run::Wanted;
use crate::session::{Metadata, SessionId};
use crate::shell;
use crate::skill::{self, Skill};

/// The answers name the folder they are about.
pub fn at(location: &Location, data: impl Into<Value>) -> Json<Value> {
    Json(json!({"location": location, "data": data.into()}))
}

pub async fn here(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let path = Path::new(&location.directory);
    if path.exists() && !path.is_dir() {
        return Err(anyhow::anyhow!("{} is not a folder", location.directory).into());
    }
    app.config.entries(&location.directory).await?;
    let project = app.engine.projects.resolve(&location.directory).await?;
    let (directory, canonical) = (&project.directory, &project.canonical);
    let project = json!({"id": project.id, "directory": directory, "canonical": canonical});
    Ok(Json(json!({"directory": location.directory, "project": project})))
}

#[derive(Deserialize)]
pub struct Archived {
    archived: Option<Flag>,
}

pub async fn projects(State(app): super::State, Query(query): Query<Archived>) -> Result<Json<Vec<Value>>> {
    Ok(Json(app.engine.projects.list(query.archived == Some(Flag::True)).await?))
}

/// Experiments that clients would take part in. There are none here.
pub async fn flags(Here(location): Here) -> Json<Value> {
    let names = ["full_codemode", "mcp_apps", "sidebar_multi_select", "no_project"];
    at(&location, serde_json::Map::from_iter(names.map(|name| (name.to_owned(), false.into()))))
}

/// Other repositories that opencode can offer to the model. This server has no such thing.
pub async fn references(Here(location): Here) -> Json<Value> {
    at(&location, json!([]))
}

/// What the agents in this folder may not do without being allowed to.
pub async fn requests(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    app.config.entries(&location.directory).await?;
    Ok(at(&location, serde_json::to_value(app.engine.permissions.list_in(&location))?))
}

async fn all_agents(app: &Arc<App>, location: &Location) -> Result<Vec<Agent>> {
    let entries = app.config.entries(&location.directory).await?;
    app.lists.follow(location, &entries);
    Ok(agent::all(&entries, &app.engine.paths.home).into_values().collect())
}

pub async fn agents(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let agents = all_agents(&app, &location).await?;
    Ok(at(&location, agents.iter().map(Agent::shown).collect::<Vec<_>>()))
}

pub async fn agent(State(app): super::State, Here(location): Here, Item(id): Item) -> Result<Json<Value>> {
    let agents = all_agents(&app, &location).await?;
    let found = agents.iter().find(|agent| agent.id == id);
    Ok(at(&location, found.ok_or(Error::AgentNotFound(id))?.shown()))
}

pub async fn commands(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let entries = app.config.entries(&location.directory).await?;
    app.lists.follow(&location, &entries);
    let project = app.engine.projects.resolve(&location.directory).await?;
    let prompts = app.engine.servers.at(&location).await?.prompts();
    let shown = |command: Command| {
        let mut shown = json!({"name": command.name});
        if let Some(description) = command.description {
            shown["description"] = description.into();
        }
        shown
    };
    Ok(at(&location, command::all(&entries, &project.directory, prompts).into_values().map(shown).collect::<Vec<_>>()))
}

pub async fn skills(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let entries = app.config.entries(&location.directory).await?;
    app.lists.follow(&location, &entries);
    let skills = skill::all(&entries, &app.engine.paths, Path::new(&location.directory));
    Ok(at(&location, skills.values().map(Skill::shown).collect::<Vec<_>>()))
}

/// This server has no plugins. Clients ask all the same.
pub async fn plugins(Here(location): Here) -> Json<Value> {
    at(&location, json!([]))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct CheckPlugins {
    target: Option<String>,
}

pub async fn check_plugins(Here(location): Here, input::Json(check): input::Json<CheckPlugins>) -> Result<Json<Value>> {
    match check.target {
        Some(target) => Err(Error::Invalid {
            message: format!("Plugin package is not in the current server inventory: {target}"),
            kind: None,
            field: Some("target"),
        }),
        None => Ok(at(&location, json!([]))),
    }
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct UpdatePlugins {
    targets: Vec<String>,
}

pub async fn update_plugins(input::Json(update): input::Json<UpdatePlugins>) -> Result<StatusCode> {
    if update.targets.is_empty() {
        return Ok(StatusCode::NO_CONTENT);
    }
    let targets = update.targets.join(", ");
    let message = format!("Plugin packages are not in the current server inventory: {targets}");
    Err(Error::Invalid { message, kind: None, field: Some("targets") })
}

pub async fn forms(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    Ok(at(&location, serde_json::to_value(app.engine.forms.list(None, Some(&location)))?))
}

pub async fn shells(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    Ok(at(&location, serde_json::to_value(app.engine.shells.running(&location))?))
}

pub async fn shell(State(app): super::State, Here(location): Here, Item(id): Item) -> Result<Json<Value>> {
    let found = app.engine.shells.find(&location, &id)?;
    Ok(at(&location, serde_json::to_value(found.info())?))
}

#[derive(Deserialize)]
pub struct Range {
    #[serde(default, deserialize_with = "crate::session::list::natural")]
    cursor: Option<i64>,
    #[serde(default, deserialize_with = "crate::session::list::positive")]
    limit: Option<i64>,
}

pub async fn output(
    State(app): super::State,
    Here(location): Here,
    Item(id): Item,
    Query(range): Query<Range>,
) -> Result<Json<Value>> {
    let file = app.engine.shells.find(&location, &id)?.info().file;
    let limit = range.limit.unwrap_or(64 * 1024).unsigned_abs();
    let piece = shell::piece(&file, range.cursor.unwrap_or(0).unsigned_abs(), limit).await?;
    Ok(at(&location, serde_json::to_value(piece)?))
}

pub async fn saved(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let project = app.engine.projects.resolve(&location.directory).await?;
    Ok(Json(json!({"data": app.engine.permissions.saved(&project.id).await?})))
}

pub async fn change_saved(
    State(app): super::State,
    Item(id): Item,
    input::Json(change): input::Json<ChangeSaved>,
) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.engine.permissions.change_saved(id, change).await?})))
}

pub async fn remove_saved(State(app): super::State, Item(id): Item) -> Result<StatusCode> {
    app.engine.permissions.remove_saved(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Start {
    command: String,
    cwd: Option<String>,
    /// In milliseconds.
    timeout: Option<u64>,
    metadata: Option<Metadata>,
}

/// Runs a command for the client itself. No session hears of it.
pub async fn start_shell(
    State(app): super::State,
    Here(location): Here,
    input::Json(start): input::Json<Start>,
) -> Result<Json<Value>> {
    let entries = app.config.entries(&location.directory).await?;
    let project = app.engine.projects.resolve(&location.directory).await?;
    let metadata = start.metadata.map(|metadata| metadata.0).unwrap_or_default();
    let session = metadata.get("sessionID").and_then(Value::as_str);
    let cwd = start.cwd.filter(|cwd| !cwd.is_empty()).unwrap_or_default();
    let started = app.engine.shells.start(shell::Start {
        command: start.command,
        cwd: Location::new(Path::new(&location.directory).join(cwd)).directory.into(),
        shell: crate::run::shell_of(&entries),
        room: crate::tool::output::Room::of(&entries),
        folder: app.engine.paths.data.join("shell").join(&project.id),
        location: location.clone(),
        base: session.and_then(|session| app.engine.environment(session)),
        metadata,
        env: vec![],
        limit: start.timeout.filter(|limit| *limit > 0).map(Duration::from_millis),
    });
    let running = started.map_err(|error| Error::Unavailable { message: error.to_string(), service: "shell" })?;
    Ok(at(&location, serde_json::to_value(running.info())?))
}

pub async fn remove_shell(State(app): super::State, Here(location): Here, Item(id): Item) -> StatusCode {
    app.engine.shells.remove(&location, &id);
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
pub struct Jobs {
    #[serde(rename = "sessionID")]
    session: Option<SessionId>,
    kind: Option<String>,
    status: Option<String>,
    descendants: Option<Flag>,
}

pub async fn jobs(State(app): super::State, Query(query): Query<Jobs>) -> Result<Json<Value>> {
    let wanted = Wanted {
        session: query.session.map(|id| id.0),
        kind: query.kind,
        status: query.status,
        descendants: query.descendants == Some(Flag::True),
    };
    Ok(Json(json!({"data": app.engine.jobs(wanted).await?})))
}

#[derive(Deserialize)]
pub struct Cancel {
    quiet: Option<Flag>,
}

pub async fn cancel_job(State(app): super::State, Item(id): Item, Query(query): Query<Cancel>) -> Result<StatusCode> {
    app.engine.cancel_job(&id, query.quiet == Some(Flag::True)).await?;
    Ok(StatusCode::NO_CONTENT)
}
