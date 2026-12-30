//! The account that this computer is in, and the devices that can reach it.

use axum::Json;
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{Value, json};

use super::input::{Flag, Item, Json as Input, Query};
use crate::error::{Error, Result};
use crate::remote::{Device, User, View, browser};

pub async fn view(State(app): super::State) -> Result<Json<View>> {
    Ok(Json(app.remote.view().await?))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Address {
    email: String,
}

pub async fn mail_code(State(app): super::State, Input(address): Input<Address>) -> Result<StatusCode> {
    app.remote.mail_code(&address.email).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The account of the user.
#[derive(Deserialize)]
#[serde(rename = "object", untagged)]
pub enum Account {
    Mail {
        email: String,
        code: String,
    },
    Known {
        #[serde(rename = "userID")]
        user: String,
        email: String,
        /// Puts this computer into the account, and is ended then. Without one the account service did that already.
        session: Option<String>,
    },
}

pub async fn sign_in(state: super::State, Input(account): Input<Account>) -> Result<Json<View>> {
    match account {
        Account::Mail { email, code } => state.remote.sign_in_by_mail(&email, &code).await?,
        Account::Known { user, email, session } => {
            state.remote.sign_in(User { id: user, email }, session.as_deref()).await?;
        }
    }
    view(state).await
}

pub async fn sign_out(state: super::State) -> Result<Json<View>> {
    state.remote.sign_out().await?;
    view(state).await
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Way {
    provider: browser::Provider,
}

/// Signs in with Google or Apple. The answer says where the user has to go.
pub async fn begin_browser(State(app): super::State, Input(way): Input<Way>) -> Result<Json<Value>> {
    Ok(Json(browser::begin(app.remote.clone(), way.provider).await?))
}

pub async fn browser_status(State(app): super::State, Item(id): Item) -> Result<Json<Value>> {
    Ok(Json(app.remote.logins.status(browser::LOGIN, &id)?))
}

pub async fn cancel_browser(State(app): super::State, Item(id): Item) -> StatusCode {
    app.remote.logins.cancel(browser::LOGIN, &id);
    StatusCode::NO_CONTENT
}

/// Shows the account service that this computer asks to be let into an account.
pub async fn prove(State(app): super::State) -> Result<Json<Value>> {
    Ok(Json(app.remote.prove("pairing-v1").await?))
}

/// Where the account is signed in.
pub async fn devices(State(app): super::State) -> Result<Json<Vec<Device>>> {
    Ok(Json(app.remote.devices().await?))
}

pub async fn remove(State(app): super::State, Item(device): Item) -> Result<StatusCode> {
    app.remote.remove(&device).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub const COMPUTER: &str = "/api/experimental/computer/";

/// Another computer of the account answers, as if it had been asked itself.
pub async fn forward(State(app): super::State, request: Request) -> Result<Response> {
    let refuse = || Error::Refused("Name a computer, and what to ask it".to_owned());
    let asked = request.uri().path().strip_prefix(COMPUTER).and_then(|rest| rest.split_once('/'));
    let (computer, path) = asked.ok_or_else(refuse)?;
    // The password of this server stays here.
    let query = request.uri().query().unwrap_or_default().split('&').filter(|part| !part.starts_with("auth_token="));
    let path = format!("/{path}?{}", query.collect::<Vec<_>>().join("&"));
    let path = path.trim_end_matches('?').parse().map_err(|_| refuse())?;
    let computer = computer.to_owned();
    app.remote.forward(&computer, path, request).await
}

#[derive(Deserialize)]
pub struct Wish {
    /// Whether it has to have the same number.
    same: Option<Flag>,
}

/// Where a port of another computer can be reached on this one.
pub async fn port(
    State(app): super::State,
    Path((computer, port)): Path<(String, u16)>,
    Query(wish): Query<Wish>,
) -> Result<Json<Value>> {
    Ok(Json(json!({"port": app.remote.port(&computer, port, wish.same == Some(Flag::True)).await?})))
}

/// Where the app on this computer gets notifications. The account service knows what an address looks like.
pub async fn set_push_address(State(app): super::State, Input(address): Input<Value>) -> Result<StatusCode> {
    app.remote.set_push_address(&address).await?;
    Ok(StatusCode::NO_CONTENT)
}
