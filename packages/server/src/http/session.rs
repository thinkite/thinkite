use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use jiff::tz::TimeZone;
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{self, Id, Query};
use crate::error::{Error, Result};
use crate::project::Location;
use crate::session::list::millis;
use crate::session::{AgentId, Filter, Import, Model, New, Page, Paging, Update, stats};

pub async fn list(
    State(app): super::State,
    Query(filter): Query<Filter>,
    Query(paging): Query<Paging>,
) -> Result<Json<Page>> {
    Ok(Json(app.sessions.list(filter, paging).await?))
}

pub async fn create(State(app): super::State, input::Json(new): input::Json<New>) -> Result<Json<Value>> {
    let session = app.sessions.create(new, Location::new(&app.here)).await?;
    Ok(Json(json!({"data": session})))
}

pub async fn import(State(app): super::State, input::Json(import): input::Json<Import>) -> Result<Json<Value>> {
    let session = app.sessions.import(import, Location::new(&app.here)).await?;
    Ok(Json(json!({"data": session})))
}

pub async fn read(State(app): super::State, Id(id): Id) -> Result<Json<Value>> {
    Ok(Json(json!({"data": app.sessions.get(&id).await?})))
}

#[derive(Deserialize)]
pub struct Period {
    #[serde(default, deserialize_with = "millis")]
    from: Option<i64>,
    #[serde(default, deserialize_with = "millis")]
    to: Option<i64>,
    project: Option<String>,
    timezone: Option<String>,
    tools: Option<stats::Tools>,
}

/// What was done in a while.
pub async fn stats(State(app): super::State, Query(period): Query<Period>) -> Result<Json<Value>> {
    let zone = period.timezone.as_deref().unwrap_or("UTC");
    let zone = TimeZone::get(zone).map_err(|_| Error::Refused(format!("Invalid time zone: {zone}")))?;
    let to = period.to.unwrap_or_else(crate::id::now);
    if period.from.is_some_and(|from| from >= to) {
        return Err(Error::Refused("Stats range must end after it starts".to_owned()));
    }
    let range = stats::Range { from: period.from, to, project: period.project.filter(|project| !project.is_empty()) };
    let tools = period.tools.unwrap_or(stats::Tools::Summary);
    let collect = move |db: &rusqlite::Connection| stats::collect(db, &range, &zone, tools);
    Ok(Json(json!({"data": app.engine.db.read(collect).await?})))
}

pub async fn update(
    State(app): super::State,
    Id(id): Id,
    input::Json(update): input::Json<Update>,
) -> Result<StatusCode> {
    // An empty title asks for a new one.
    let think = update.title.as_deref() == Some("");
    let archives = update.archived == Some(true);
    app.sessions.update(id.clone(), update).await?;
    if archives {
        app.engine.terminals.remove_all(&id).await;
    }
    if think {
        app.engine.think_of_title(&id).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete(State(app): super::State, Id(id): Id) -> Result<StatusCode> {
    app.engine.delete(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Agent {
    agent: AgentId,
}

pub async fn agent(State(app): super::State, Id(id): Id, input::Json(body): input::Json<Agent>) -> Result<StatusCode> {
    app.sessions.select_agent(id, body.agent, None).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Choice {
    model: Model,
}

pub async fn model(State(app): super::State, Id(id): Id, input::Json(body): input::Json<Choice>) -> Result<StatusCode> {
    app.sessions.select_model(id, body.model, None).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct View {
    idle: i64,
}

pub async fn view(State(app): super::State, Id(id): Id, input::Json(body): input::Json<View>) -> Result<StatusCode> {
    app.sessions.view(id, body.idle).await?;
    Ok(StatusCode::NO_CONTENT)
}
