use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;

use super::input::{self, Here};
use crate::config::{Entry, Patch};
use crate::error::Result;

pub async fn read(State(app): super::State, Here(place): Here) -> Result<Json<Vec<Entry>>> {
    let entries = app.config.entries(&place.directory).await?;
    Ok(Json(entries.to_vec()))
}

pub async fn update(State(app): super::State, input::Json(patch): input::Json<Patch>) -> Result<StatusCode> {
    app.config.update(&patch)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn shells() -> Json<Vec<crate::shell::Installed>> {
    Json(crate::shell::installed())
}
