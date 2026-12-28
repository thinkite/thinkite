//! The account that this computer is in, and the devices that share its keys.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;

use super::App;
use super::input::{Item, Json as Input};
use crate::error::Result;
use crate::sharing::{Device, Member, User, View};

/// Starts to keep up with the others, if this computer did not do so yet.
async fn begin(app: &App) -> Result<()> {
    app.sharing.begin(app.remote.key().await?, app.stop.clone());
    Ok(())
}

pub async fn view(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    Ok(Json(app.sharing.view()?))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Address {
    email: String,
}

pub async fn mail_code(State(app): super::State, Input(address): Input<Address>) -> Result<StatusCode> {
    app.sharing.mail_code(&address.email).await?;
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
        /// Puts this computer into the account, and is ended then. Without one the account service knows it already.
        session: Option<String>,
        /// What the user has seen already, to type on another device.
        #[serde(rename = "joinCode")]
        code: Option<String>,
    },
}

pub async fn sign_in(State(app): super::State, Input(account): Input<Account>) -> Result<Json<View>> {
    begin(&app).await?;
    match account {
        Account::Mail { email, code } => app.sharing.sign_in_by_mail(&email, &code).await?,
        Account::Known { user, email, session, code } => {
            app.sharing.sign_in(User { id: user, email }, session.as_deref(), code).await?;
        }
    }
    if let Err(error) = app.remote.resume().await {
        // The next change or half hour tries again.
        tracing::warn!(%error, "remote control is not on again yet");
    }
    view(State(app)).await
}

pub async fn sign_out(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    // First, so that nobody gets in from here on.
    app.remote.pause().await?;
    app.sharing.sign_out().await?;
    view(State(app)).await
}

/// Where the account is signed in.
pub async fn devices(State(app): super::State) -> Result<Json<Vec<Device>>> {
    begin(&app).await?;
    Ok(Json(app.sharing.devices().await?))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Seen {
    code: Option<String>,
}

pub async fn new_code(State(app): super::State, Input(seen): Input<Option<Seen>>) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.join(seen.and_then(|seen| seen.code)).await?;
    view(State(app)).await
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Chosen {
    providers: Vec<String>,
}

/// Which providers of this computer go into the account. The others stay on this computer.
pub async fn share(State(app): super::State, Input(chosen): Input<Chosen>) -> Result<Json<View>> {
    begin(&app).await?;
    app.engine.models.accounts.share(&chosen.providers).await?;
    view(State(app)).await
}

/// Looks for changes that were made elsewhere.
pub async fn sync(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.sync().await?;
    app.remote.compare().await?;
    view(State(app)).await
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Typed {
    code: String,
    #[serde(rename = "publicKey")]
    device: Option<String>,
}

pub async fn approve(State(app): super::State, Input(typed): Input<Typed>) -> Result<Json<Member>> {
    begin(&app).await?;
    Ok(Json(app.sharing.approve(&typed.code, typed.device.as_deref()).await?))
}

pub async fn mail_start_over(State(app): super::State) -> Result<StatusCode> {
    begin(&app).await?;
    app.sharing.mail_start_over().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Mailed {
    code: String,
}

pub async fn start_over(State(app): super::State, Input(mailed): Input<Mailed>) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.start_over(&mailed.code).await?;
    view(State(app)).await
}

pub async fn remove(State(app): super::State, Item(device): Item) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.remove(&device).await?;
    view(State(app)).await
}
