//! What git says about a folder, and finding files in it.

use std::path::Path;

use axum::Json;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::App;
use super::input::{Here, Query};
use super::place::at;
use super::server::feed;
use crate::changes;
use crate::error::{Error, Result};
use crate::event::Event;
use crate::find;
use crate::project::{Location, Project};
use crate::vcs::{Checkout, Mode, New};

/// The most branches that are listed at once.
const MAX_BRANCHES: i64 = 100;

/// Answers with what git says, or with `without` in a folder that has no repository.
async fn ask<T: Serialize>(
    app: &App,
    location: &Location,
    without: Value,
    question: impl AsyncFnOnce(Checkout<'_>, &Project) -> Result<T>,
) -> Result<Json<Value>> {
    let project = app.engine.projects.resolve(&location.directory).await?;
    if project.vcs != Some("git") {
        return Ok(at(location, without));
    }
    let checkout = Checkout { folder: Path::new(&location.directory), worktree: &project.directory };
    Ok(at(location, serde_json::to_value(question(checkout, &project).await?)?))
}

fn unavailable(problem: impl Into<String>) -> Error {
    Error::Unavailable { message: problem.into(), service: "vcs" }
}

pub async fn info(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    let without = json!({"branch": {}});
    ask(&app, &location, without, async |checkout, project| {
        let branches = checkout.branches().await;
        if let Some(repository) = app.engine.projects.repository(project) {
            app.branches.follow(&repository.git_dir, &location, branches.current.clone());
        }
        Ok(json!({"provider": "git", "branch": branches}))
    })
    .await
}

/// Says so whenever the other questions may have new answers.
pub async fn changes(State(app): super::State, Here(location): Here) -> Response {
    let changes = changes::of(Path::new(&location.directory), &app.engine.paths.home);
    let changes = changes.map(move |()| Event::new("vcs.changed", json!({})).at(location.clone()));
    feed(changes, app.stop.clone()).into_response()
}

pub async fn base(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    ask(&app, &location, Value::Null, async |checkout, _| checkout.base().await.map_err(unavailable)).await
}

pub async fn status(State(app): super::State, Here(location): Here) -> Result<Json<Value>> {
    ask(&app, &location, json!([]), async |checkout, _| Ok(checkout.status().await)).await
}

#[derive(Deserialize)]
pub struct Branches {
    search: Option<String>,
    #[serde(default, deserialize_with = "crate::session::list::positive")]
    limit: Option<i64>,
}

pub async fn branches(
    State(app): super::State,
    Here(location): Here,
    Query(query): Query<Branches>,
) -> Result<Json<Value>> {
    let limit = query.limit.unwrap_or(50).min(MAX_BRANCHES) as usize;
    ask(&app, &location, json!([]), async |checkout, _| Ok(checkout.all_branches(query.search.as_deref(), limit).await))
        .await
}

#[derive(Deserialize)]
pub struct Diff {
    mode: Mode,
    #[serde(default, deserialize_with = "crate::session::list::natural")]
    context: Option<i64>,
    base: Option<String>,
    untracked: Option<New>,
}

pub async fn diff(State(app): super::State, Here(location): Here, Query(query): Query<Diff>) -> Result<Json<Value>> {
    let context = query.context.and_then(|lines| u32::try_from(lines).ok());
    ask(&app, &location, json!([]), async |checkout, _| {
        let new = query.untracked.unwrap_or_default();
        checkout.diff(query.mode, query.base.as_deref(), context, new).await.map_err(unavailable)
    })
    .await
}

#[derive(Deserialize)]
pub struct Find {
    query: String,
    #[serde(rename = "type")]
    kind: Option<find::Kind>,
    #[serde(default, deserialize_with = "crate::session::list::positive")]
    limit: Option<i64>,
}

pub async fn find(State(app): super::State, Here(location): Here, Query(query): Query<Find>) -> Result<Json<Value>> {
    let project = app.engine.projects.resolve(&location.directory).await?;
    let folder = Path::new(&location.directory);
    let limited = project.vcs.is_none() || folder == app.engine.paths.home;
    let limit = query.limit.unwrap_or(50) as usize;
    let found = app.finder.find(folder, limited, query.query, query.kind, limit).await?;
    Ok(at(&location, serde_json::to_value(found)?))
}
