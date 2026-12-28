//! The account that this computer is in, and the devices that share its keys.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::App;
use super::input::{Item, Json as Input};
use crate::config::Patch;
use crate::error::Result;
use crate::sharing::{Device, Member, Offer, Own, User, View};

/// Starts to keep up with the others, if this computer did not do so yet.
async fn begin(app: &App) -> Result<()> {
    app.sharing.begin(app.remote.key().await?, app.stop.clone());
    Ok(())
}

/// The model providers that are only on this computer.
fn own(app: &App) -> Own {
    Own { keys: app.engine.models.accounts.own_keys(), endpoints: app.config.endpoints() }
}

#[derive(Serialize)]
pub struct Shown {
    #[serde(flatten)]
    view: View,
    /// What could move into the account.
    offers: Vec<Offer>,
}

pub async fn view(State(app): super::State) -> Result<Json<Shown>> {
    begin(&app).await?;
    Ok(Json(Shown { view: app.sharing.view()?, offers: app.sharing.offers(&own(&app)) }))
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

pub async fn sign_in(State(app): super::State, Input(account): Input<Account>) -> Result<Json<Shown>> {
    begin(&app).await?;
    match account {
        Account::Mail { email, code } => app.sharing.sign_in_by_mail(&email, &code).await?,
        Account::Known { user, email, session, code } => {
            app.sharing.sign_in(User { id: user, email }, session.as_deref(), code).await?;
        }
    }
    if let Err(error) = app.remote.follow().await {
        tracing::warn!(%error, "other devices may not reach this computer yet");
    }
    view(State(app)).await
}

pub async fn sign_out(State(app): super::State) -> Result<Json<Shown>> {
    begin(&app).await?;
    app.sharing.sign_out().await?;
    app.remote.follow().await?;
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

pub async fn new_code(State(app): super::State, Input(seen): Input<Option<Seen>>) -> Result<Json<Shown>> {
    begin(&app).await?;
    app.sharing.join(seen.and_then(|seen| seen.code)).await?;
    view(State(app)).await
}

#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Chosen {
    providers: Vec<String>,
}

/// Moves providers of this computer into the account.
pub async fn share(State(app): super::State, Input(chosen): Input<Chosen>) -> Result<Json<Shown>> {
    begin(&app).await?;
    let own = own(&app);
    let chosen: Vec<_> =
        own.ids().filter(|id| chosen.providers.iter().any(|one| one == id)).map(str::to_owned).collect();
    app.engine.models.accounts.share(&own, &chosen).await?;
    for id in chosen.iter().filter(|id| own.endpoints.contains_key(*id)) {
        app.config.update(&Patch::provider(id, None))?;
    }
    view(State(app)).await
}

/// Where the app on this computer gets notifications. The account service knows what an address looks like.
pub async fn set_push_address(State(app): super::State, Input(address): Input<Value>) -> Result<StatusCode> {
    begin(&app).await?;
    app.sharing.set_push_address(address).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Looks for changes that were made elsewhere.
pub async fn sync(State(app): super::State) -> Result<Json<Shown>> {
    begin(&app).await?;
    app.sharing.sync().await?;
    app.remote.follow().await?;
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

pub async fn start_over(State(app): super::State, Input(mailed): Input<Mailed>) -> Result<Json<Shown>> {
    begin(&app).await?;
    app.sharing.start_over(&mailed.code).await?;
    view(State(app)).await
}

pub async fn remove(State(app): super::State, Item(device): Item) -> Result<Json<Shown>> {
    begin(&app).await?;
    app.sharing.remove(&device).await?;
    view(State(app)).await
}
