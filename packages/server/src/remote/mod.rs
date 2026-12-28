//! The user's other devices reach the server over iroh, which connects two computers wherever they are and encrypts what
//! they say. They can while this computer is in an account.
//!
//! A device comes in with a credential that the account service signed for it (`credential.rs`). It shows that on its
//! first connection (`calls.rs`), and the others stand and fall with it (`gate.rs`): one carries requests to this server,
//! one the connections to the pages the agent shows (`tunnels.rs`).

mod calls;
pub mod command;
mod credential;
mod gate;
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
use tokio::sync::{Mutex, OnceCell};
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
}

/// Where devices of an account come in.
struct Door {
    account: String,
    router: iroh::protocol::Router,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    public_key: String,
    /// Whether the devices of the account can connect.
    listening: bool,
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
    secret: OnceCell<SecretKey>,
    door: Mutex<Option<Door>>,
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
            secret: OnceCell::new(),
            door: Mutex::default(),
        }
    }

    /// Lets devices in and shuts them out from here on, as the user signs in and out.
    pub fn begin(self: &Arc<Self>, router: Router, stop: CancellationToken) {
        self.router.get_or_init(|| router);
        let (this, mut changes) = (self.clone(), self.sharing.changes());
        tokio::spawn(async move {
            loop {
                if let Err(error) = this.follow().await {
                    // The next change or half hour tries again.
                    tracing::warn!(%error, "other devices may not reach this computer");
                }
                tokio::select! {
                    _ = changes.changed() => {}
                    () = stop.cancelled() => return,
                }
            }
        });
    }

    /// Devices of the account can connect, and see this computer on their list, exactly while it has the account's keys.
    pub async fn follow(&self) -> Result<()> {
        let account = {
            let mut door = self.door.lock().await;
            let account = self.sharing.account().filter(|_| self.sharing.is_in());
            if door.as_ref().map(|door| &door.account) != account.as_ref() {
                shut(&mut door).await;
            }
            if let (None, Some(account)) = (&*door, &account) {
                *door = self.open(account.clone()).await?;
            }
            account
        };
        if account.is_some() && self.sharing.is_listed() == Some(false) {
            self.sharing.list().await?;
        }
        Ok(())
    }

    /// By its public half other devices know this computer.
    pub async fn key(&self) -> Result<SecretKey> {
        Ok(self.secret.get_or_try_init(async || self.load()).await?.clone())
    }

    pub async fn status(&self) -> Result<Status> {
        let public_key = text(self.key().await?.public().as_bytes());
        Ok(Status { public_key, listening: self.door.lock().await.is_some() })
    }

    pub async fn prove(&self) -> Result<Proof> {
        let secret = self.key().await?;
        let public_key = text(secret.public().as_bytes());
        let issued_at = id::now() / 1000;
        let signed = format!("thinkite-computer-pairing-v1\n{public_key}\n{issued_at}");
        let signature = text(secret.sign(signed.as_bytes()).to_bytes());
        Ok(Proof { public_key, issued_at, signature })
    }

    pub async fn close(&self) {
        shut(&mut *self.door.lock().await).await;
    }

    async fn open(&self, account: String) -> anyhow::Result<Option<Door>> {
        let Some(router) = self.router.get() else { return Ok(None) };
        let secret = self.key().await?;
        let host = text(secret.public().as_bytes());
        let is_local = setting("REMOTE_LOCAL").is_some();
        let builder = if is_local { Endpoint::builder(presets::Minimal) } else { Endpoint::builder(presets::N0) };
        let endpoint = builder.secret_key(secret).bind().await?;
        tracing::info!(sockets = ?endpoint.bound_sockets(), "other devices can connect");
        let gate = Gate::new(account.clone(), host, self.trusted.clone(), self.sharing.clone());
        let door = iroh::protocol::Router::builder(endpoint)
            .accept(b"thinkite/rpc/1", Calls { gate: gate.clone(), engine: self.engine.clone() })
            .accept(b"thinkite/http/1", Http::new(gate.clone(), router))
            .accept(b"thinkite/tcp/1", Tcp(gate));
        Ok(Some(Door { account, router: door.spawn() }))
    }

    fn load(&self) -> anyhow::Result<SecretKey> {
        match fs::read(&self.file) {
            Ok(text) => {
                let saved: Saved = serde_json::from_slice(&text).context("cannot understand remote.json")?;
                Ok(SecretKey::from_bytes(&key(&saved.key).context("the key in remote.json is damaged")?))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let new = SecretKey::from_bytes(&rand::random());
                self.save(&new)?;
                Ok(new)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn save(&self, secret: &SecretKey) -> anyhow::Result<()> {
        let saved = Saved { key: text(secret.to_bytes()) };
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
async fn shut(door: &mut Option<Door>) {
    if let Some(door) = door.take()
        && let Err(error) = door.router.shutdown().await
    {
        tracing::warn!(%error, "remote control did not end well");
    }
}
