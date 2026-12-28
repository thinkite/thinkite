//! How the user's other devices reach this computer.

use axum::Json;
use axum::extract::State;

use crate::error::Result;
use crate::remote::{Proof, Status};

pub async fn status(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.status().await?))
}

pub async fn prove(State(app): super::State) -> Result<Json<Proof>> {
    Ok(Json(app.remote.prove().await?))
}
