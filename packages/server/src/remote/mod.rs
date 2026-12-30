//! The user's other devices reach the server over iroh, which connects two computers wherever they are and encrypts what
//! they say. They can while this computer is in the user's account (`account.rs`).
//!
//! A device comes in with a credential that the account service signed for it (`credential.rs`). It shows that on its
//! first connection (`calls.rs`), and the others stand and fall with it (`gate.rs`): one carries requests to this server,
//! one the connections to the pages the agent shows (`tunnels.rs`).
//!
//! `dial.rs` is the other direction: this computer comes in at another one, as a device of the same account.

mod account;
pub mod browser;
mod calls;
pub mod command;
mod credential;
mod dial;
mod gate;
mod service;
mod tunnels;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use anyhow::Context;
use axum::Router;
use base64::Engine as _;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use iroh::endpoint::{Endpoint, presets};
use iroh::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub use self::account::View;
use self::calls::Calls;
use self::dial::Links;
use self::gate::Gate;
use self::service::Service;
pub use self::service::{Device, User};
use self::tunnels::{Http, Tcp};
use crate::account::login::Logins;
use crate::error::Result;
use crate::event::{Bus, Event};
use crate::paths::{Paths, setting};
use crate::run::Engine;

/// Signs the credentials at account.thinkite.dev. To replace it, first release a version that knows both.
const SERVICE_KEY: &str = "bONI2HiK1v7-I9BnF8FzgGG16RjP5-NYoyG736xk7cc";

fn text(bytes: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

fn key(text: &str) -> Option<[u8; 32]> {
    BASE64_URL_SAFE_NO_PAD.decode(text).ok()?.try_into().ok()
}

/// What is kept in the file.
#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Saved {
    /// Devices know this computer by the public half.
    key: String,
    /// The account that this computer is in, whose devices may come in.
    owner: Option<String>,
    /// The address that the user signed in with.
    email: Option<String>,
    /// The user signed out, and the account service does not know yet.
    is_leaving: bool,
}

struct State {
    secret: SecretKey,
    saved: Saved,
    /// Another device signed this computer out.
    was_turned_out: bool,
    /// There is none if it did not start.
    door: Option<iroh::protocol::Router>,
}

pub struct Remote {
    file: PathBuf,
    trusted: Arc<[PublicKey]>,
    engine: Arc<Engine>,
    bus: Bus,
    service: Service,
    /// Answers what devices ask.
    router: OnceLock<Router>,
    state: Mutex<Option<State>>,
    /// One conversation with the service at a time.
    turn: Mutex<()>,
    links: Links,
    pub logins: Logins,
}

impl Remote {
    pub fn new(paths: &Paths, engine: Arc<Engine>, bus: Bus, client: reqwest::Client) -> Self {
        let keys = setting("ACCOUNT_KEYS").unwrap_or_else(|| SERVICE_KEY.to_owned());
        let trusted = keys.split(',').filter_map(|text| PublicKey::from_bytes(&key(text.trim())?).ok()).collect();
        Self {
            file: paths.data.join("remote.json"),
            trusted,
            engine,
            bus,
            service: Service::new(client),
            router: OnceLock::new(),
            state: Mutex::default(),
            turn: Mutex::default(),
            links: Links::default(),
            logins: Logins::default(),
        }
    }

    /// Opens the door again if this computer was in an account when the last server stopped.
    pub async fn begin(self: Arc<Self>, router: Router, stop: CancellationToken) -> Result<()> {
        self.router.get_or_init(|| router);
        self.clone().follow(stop);
        if !self.file.exists() {
            return Ok(());
        }
        let mut state = self.state.lock().await;
        self.open(self.load(&mut state)?).await;
        Ok(())
    }

    /// By its public half other devices know this computer.
    async fn key(&self) -> Result<SecretKey> {
        let mut state = self.state.lock().await;
        Ok(self.load(&mut state)?.secret.clone())
    }

    /// What this computer reaches others with, while it is in an account.
    async fn endpoint(&self) -> Option<Endpoint> {
        Some(self.state.lock().await.as_ref()?.door.as_ref()?.endpoint().clone())
    }

    /// Remembers the account, and lets in its devices, or nobody. Those of another account are out at once.
    async fn settle(&self, user: Option<User>, is_leaving: bool, was_turned_out: bool) -> Result<()> {
        let mut state = self.state.lock().await;
        let state = self.load(&mut state)?;
        let (owner, email) = user.map(|User { id, email }| (id, email)).unzip();
        if state.saved.owner != owner {
            shut(state).await;
        }
        state.saved = Saved { key: std::mem::take(&mut state.saved.key), owner, email, is_leaving };
        state.was_turned_out = was_turned_out;
        // Before anybody can come in, so that a crash does not bring back the last owner.
        self.save(&state.saved)?;
        self.open(state).await;
        self.bus.publish(Event::new("account.updated", json!({})));
        Ok(())
    }

    pub async fn close(&self) {
        if let Some(state) = &mut *self.state.lock().await {
            shut(state).await;
        }
    }

    /// A door that does not open is no error: the next call tries again.
    async fn open(&self, state: &mut State) {
        let Some(owner) = state.saved.owner.clone().filter(|_| state.door.is_none()) else { return };
        let Some(router) = self.router.get() else { return };
        let is_local = setting("REMOTE_LOCAL").is_some();
        let builder = if is_local { Endpoint::builder(presets::Minimal) } else { Endpoint::builder(presets::N0) };
        let endpoint = match builder.secret_key(state.secret.clone()).bind().await {
            Ok(endpoint) => endpoint,
            Err(error) => return tracing::error!(%error, "other devices cannot connect"),
        };
        tracing::info!(sockets = ?endpoint.bound_sockets(), "other devices can connect");
        let gate = Gate::new(owner, text(state.secret.public().as_bytes()), self.trusted.clone());
        let door = iroh::protocol::Router::builder(endpoint)
            .accept(b"thinkite/rpc/1", Calls { gate: gate.clone(), engine: self.engine.clone() })
            .accept(b"thinkite/http/1", Http::new(gate.clone(), router))
            .accept(b"thinkite/tcp/1", Tcp(gate));
        state.door = Some(door.spawn());
    }

    fn load<'a>(&self, state: &'a mut Option<State>) -> Result<&'a mut State> {
        if state.is_none() {
            let new = match fs::read(&self.file) {
                Ok(text) => {
                    let saved: Saved = serde_json::from_slice(&text).context("cannot understand remote.json")?;
                    let secret = SecretKey::from_bytes(&key(&saved.key).context("the key in remote.json is damaged")?);
                    State { secret, saved, was_turned_out: false, door: None }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let secret = SecretKey::from_bytes(&rand::random());
                    let saved = Saved { key: text(secret.to_bytes()), ..Saved::default() };
                    self.save(&saved)?;
                    State { secret, saved, was_turned_out: false, door: None }
                }
                Err(error) => return Err(error.into()),
            };
            *state = Some(new);
        }
        Ok(state.as_mut().context("just loaded")?)
    }

    fn save(&self, saved: &Saved) -> anyhow::Result<()> {
        let draft = self.file.with_extension("json.tmp");
        let _ = fs::remove_file(&draft);
        let mut open = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&draft)?;
        open.write_all(&serde_json::to_vec(saved)?)?;
        open.sync_all()?;
        fs::rename(&draft, &self.file)?;
        Ok(())
    }
}

/// Everybody has to leave.
async fn shut(state: &mut State) {
    if let Some(door) = state.door.take()
        && let Err(error) = door.shutdown().await
    {
        tracing::warn!(%error, "remote control did not end well");
    }
}
