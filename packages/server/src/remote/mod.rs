//! The user's other devices reach the server over iroh, which connects two computers wherever they are and encrypts what
//! they say. Off, unless the user turns it on for their account.
//!
//! A device comes in with a credential that the account service signed for it (`credential.rs`). It shows that on its
//! first connection (`calls.rs`), and the others stand and fall with it (`gate.rs`): one carries requests to this server,
//! one the connections to the pages the agent shows (`tunnels.rs`).

mod calls;
pub mod command;
mod credential;
mod gate;
mod switch;
mod tunnels;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, OnceLock};

use anyhow::Context;
use axum::Router;
use base64::Engine as _;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use iroh::endpoint::{Endpoint, presets};
use iroh::{PublicKey, SecretKey};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use self::calls::Calls;
use self::gate::Gate;
use self::tunnels::{Http, Tcp};
use crate::error::Result;
use crate::id;
use crate::paths::{Paths, setting};
use crate::run::Engine;
use crate::sharing::Sharing;

/// Signs the credentials at account.thinkite.dev. To replace it, first release a version that knows both.
const SERVICE_KEY: &str = "bONI2HiK1v7-I9BnF8FzgGG16RjP5-NYoyG736xk7cc";

fn text(bytes: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

fn key(text: &str) -> Option<[u8; 32]> {
    BASE64_URL_SAFE_NO_PAD.decode(text).ok()?.try_into().ok()
}

/// What is kept in the file.
#[derive(Serialize, Deserialize)]
struct Saved {
    /// Devices know this computer by the public half.
    key: String,
    /// The account whose devices may come in, while remote control is on.
    owner: Option<String>,
    /// The account for which it goes on as soon as this computer has the account's keys: it was on when the user signed
    /// out, or they turned it on before another device let this computer in.
    #[serde(default)]
    paused: Option<String>,
}

struct State {
    secret: SecretKey,
    owner: Option<String>,
    paused: Option<String>,
    /// There is none if it did not start.
    door: Option<iroh::protocol::Router>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    public_key: String,
    #[serde(rename = "ownerID")]
    owner: Option<String>,
    /// If not although it is on, it did not start.
    listening: bool,
    /// Another device took this computer off the list, which turned it off.
    was_removed: bool,
}

/// Asks the account service for a code to be let into an account with, and proves that this computer has its key.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proof {
    public_key: String,
    issued_at: i64,
    signature: String,
}

pub struct Remote {
    file: PathBuf,
    trusted: Arc<[PublicKey]>,
    engine: Arc<Engine>,
    sharing: Arc<Sharing>,
    /// Answers what devices ask.
    router: OnceLock<Router>,
    state: Mutex<Option<State>>,
    /// One at a time compares what is on here with the list of the account.
    switch: Mutex<()>,
    was_removed: AtomicBool,
}

impl Remote {
    pub fn new(paths: &Paths, engine: Arc<Engine>, sharing: Arc<Sharing>) -> Self {
        let keys = setting("ACCOUNT_KEYS").unwrap_or_else(|| SERVICE_KEY.to_owned());
        let trusted = keys.split(',').filter_map(|text| PublicKey::from_bytes(&key(text.trim())?).ok()).collect();
        let file = paths.data.join("remote.json");
        Self {
            file,
            trusted,
            engine,
            sharing,
            router: OnceLock::new(),
            state: Mutex::default(),
            switch: Mutex::default(),
            was_removed: AtomicBool::default(),
        }
    }

    /// Opens the door again if remote control was on when the last server stopped.
    pub async fn begin(self: &Arc<Self>, router: Router, stop: CancellationToken) -> Result<()> {
        self.router.get_or_init(|| router);
        tokio::spawn(self.clone().keep_up(stop));
        if !self.file.exists() {
            return Ok(());
        }
        let mut state = self.state.lock().await;
        self.open(self.load(&mut state)?).await;
        Ok(())
    }

    /// By its public half other devices know this computer.
    pub async fn key(&self) -> Result<SecretKey> {
        let mut state = self.state.lock().await;
        Ok(self.load(&mut state)?.secret.clone())
    }

    pub async fn status(&self) -> Result<Status> {
        let mut state = self.state.lock().await;
        Ok(self.describe(self.load(&mut state)?))
    }

    /// Lets in the devices of this account, or nobody. Those of another account are out at once.
    async fn turn(&self, owner: Option<String>) -> Result<Status> {
        let mut state = self.state.lock().await;
        let state = self.load(&mut state)?;
        if state.owner != owner || state.paused.is_some() {
            if state.owner != owner {
                shut(state).await;
            }
            state.owner = owner;
            state.paused = None;
            // Before anybody can come in, so that a crash does not bring back the last owner.
            self.save(state)?;
        }
        self.open(state).await;
        Ok(self.describe(state))
    }

    /// The user signs out: off, but only until they are back.
    pub async fn pause(&self) -> Result<()> {
        let mut state = self.state.lock().await;
        let state = self.load(&mut state)?;
        shut(state).await;
        state.paused = state.owner.take().or(state.paused.take());
        self.was_removed.store(false, Relaxed);
        Ok(self.save(state)?)
    }

    async fn postpone(&self, account: String) -> Result<()> {
        let mut state = self.state.lock().await;
        let state = self.load(&mut state)?;
        shut(state).await;
        state.owner = None;
        state.paused = Some(account);
        Ok(self.save(state)?)
    }

    /// Whether it goes on for this account by itself.
    async fn is_paused_for(&self, account: &str) -> Result<bool> {
        let mut state = self.state.lock().await;
        Ok(self.load(&mut state)?.paused.as_deref() == Some(account))
    }

    pub async fn prove(&self) -> Result<Proof> {
        let mut state = self.state.lock().await;
        let secret = &self.load(&mut state)?.secret;
        let public_key = text(secret.public().as_bytes());
        let issued_at = id::now() / 1000;
        let signed = format!("thinkite-computer-pairing-v1\n{public_key}\n{issued_at}");
        let signature = text(secret.sign(signed.as_bytes()).to_bytes());
        Ok(Proof { public_key, issued_at, signature })
    }

    pub async fn close(&self) {
        if let Some(state) = &mut *self.state.lock().await {
            shut(state).await;
        }
    }

    /// A door that does not open is no error: the next call tries again.
    async fn open(&self, state: &mut State) {
        let Some(owner) = state.owner.clone().filter(|_| state.door.is_none()) else { return };
        let Some(router) = self.router.get() else { return };
        let is_local = setting("REMOTE_LOCAL").is_some();
        let builder = if is_local { Endpoint::builder(presets::Minimal) } else { Endpoint::builder(presets::N0) };
        let endpoint = match builder.secret_key(state.secret.clone()).bind().await {
            Ok(endpoint) => endpoint,
            Err(error) => return tracing::error!(%error, "other devices cannot connect"),
        };
        tracing::info!(sockets = ?endpoint.bound_sockets(), "other devices can connect");
        let gate = Gate::new(owner, text(state.secret.public().as_bytes()), self.trusted.clone(), self.sharing.clone());
        let door = iroh::protocol::Router::builder(endpoint)
            .accept(b"thinkite/rpc/1", Calls { gate: gate.clone(), engine: self.engine.clone() })
            .accept(b"thinkite/http/1", Http::new(gate.clone(), router))
            .accept(b"thinkite/tcp/1", Tcp(gate));
        state.door = Some(door.spawn());
    }

    fn describe(&self, state: &State) -> Status {
        let public = state.secret.public();
        Status {
            public_key: text(public.as_bytes()),
            owner: state.owner.clone(),
            listening: state.door.is_some(),
            was_removed: self.was_removed.load(Relaxed),
        }
    }

    fn load<'a>(&self, state: &'a mut Option<State>) -> Result<&'a mut State> {
        if state.is_none() {
            let new = match fs::read(&self.file) {
                Ok(text) => {
                    let saved: Saved = serde_json::from_slice(&text).context("cannot understand remote.json")?;
                    let secret = SecretKey::from_bytes(&key(&saved.key).context("the key in remote.json is damaged")?);
                    State { secret, owner: saved.owner, paused: saved.paused, door: None }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let new =
                        State { secret: SecretKey::from_bytes(&rand::random()), owner: None, paused: None, door: None };
                    self.save(&new)?;
                    new
                }
                Err(error) => return Err(error.into()),
            };
            *state = Some(new);
        }
        Ok(state.as_mut().context("just loaded")?)
    }

    fn save(&self, state: &State) -> anyhow::Result<()> {
        let saved =
            Saved { key: text(state.secret.to_bytes()), owner: state.owner.clone(), paused: state.paused.clone() };
        let draft = self.file.with_extension("json.tmp");
        let _ = fs::remove_file(&draft);
        let mut open = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&draft)?;
        open.write_all(&serde_json::to_vec(&saved)?)?;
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
