//! Which devices share the keys of the account.

use axum::Json;
use axum::extract::State;
use serde::Deserialize;

use super::App;
use super::input::{Item, Json as Input};
use crate::error::Result;
use crate::sharing::{Member, Stranger, View};

/// Starts to keep up with the others, if this computer did not do so yet.
async fn begin(app: &App) -> Result<()> {
    app.sharing.begin(app.remote.key().await?, app.stop.clone());
    Ok(())
}

pub async fn view(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    Ok(Json(app.sharing.view()?))
}

/// The account of the user, and what this computer is called there.
#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Account {
    #[serde(rename = "userID")]
    user: String,
    name: String,
    kind: String,
}

pub async fn sign_in(State(app): super::State, Input(account): Input<Account>) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.sign_in(account.user, account.name, account.kind).await?;
    view(State(app)).await
}

pub async fn sign_out(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.sign_out().await?;
    view(State(app)).await
}

/// A computer that is in no account says who it is, and whose.
#[derive(Deserialize)]
#[serde(rename = "object")]
pub struct Newcomer {
    name: Option<String>,
    kind: Option<String>,
    email: Option<String>,
}

pub async fn new_code(State(app): super::State, Input(new): Input<Newcomer>) -> Result<Json<View>> {
    begin(&app).await?;
    let stranger = new.name.zip(new.kind).zip(new.email);
    let stranger = stranger.map(|((name, kind), email)| Stranger { name, kind, email });
    app.sharing.start_joining(stranger).await?;
    view(State(app)).await
}

pub async fn sync(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.sync().await?;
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

pub async fn ignore(State(app): super::State, Item(device): Item) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.ignore(&device).await?;
    view(State(app)).await
}

pub async fn start_over(State(app): super::State) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.start_over().await?;
    view(State(app)).await
}

pub async fn remove(State(app): super::State, Item(device): Item) -> Result<Json<View>> {
    begin(&app).await?;
    app.sharing.remove(&device).await?;
    view(State(app)).await
}
