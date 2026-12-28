//! Turns remote control on and off.

use axum::Json;
use axum::extract::State;

use crate::error::Result;
use crate::remote::{Proof, Status};

pub async fn status(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.status().await?))
}

pub async fn open(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.allow().await?))
}

pub async fn close(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.forbid().await?))
}

pub async fn prove(State(app): super::State) -> Result<Json<Proof>> {
    Ok(Json(app.remote.prove().await?))
}
