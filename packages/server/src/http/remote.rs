//! Turns remote control on and off.

use axum::Json;
use axum::extract::State;
use serde::Deserialize;

use super::input::Json as Input;
use crate::error::Result;
use crate::remote::{Purpose, Registration, Status};

/// The account of the user, as the account service knows it.
#[derive(Deserialize)]
pub struct Account {
    #[serde(rename = "userID")]
    user: String,
}

pub async fn status(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.status().await?))
}

pub async fn open(State(app): super::State, Input(account): Input<Account>) -> Result<Json<Status>> {
    Ok(Json(app.remote.turn(Some(account.user)).await?))
}

pub async fn close(State(app): super::State) -> Result<Json<Status>> {
    Ok(Json(app.remote.turn(None).await?))
}

pub async fn register(State(app): super::State, Input(account): Input<Account>) -> Result<Json<Registration>> {
    Ok(Json(app.remote.register(&account.user).await?))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Wish {
    purpose: Purpose,
}

pub async fn prove(State(app): super::State, Input(wish): Input<Wish>) -> Result<Json<Registration>> {
    Ok(Json(app.remote.prove(wish.purpose).await?))
}
