//! The devices of an account share their API keys, and nobody else can read them, not even the account service. The crate
//! `circle` has the encryption. Here is what this computer remembers, and how it keeps up with the others.
//!
//! While it is signed in and was let in, the account's keys count, and its own are left alone until it signs out.

mod join;
mod login;
mod secrets;
mod service;

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::Context;
use circle::{Correspondent, Edition, Key};
use iroh::SecretKey;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

use self::join::Joining;
pub use self::login::{Device, User};
use self::secrets::Secrets;
pub use self::secrets::{ApiKey, Change, Member};
use self::service::Trouble;
pub use self::service::{ANSWER, url};
use self::service::{Asking, Next, Right, Service, Stored, bytes, key, text};
use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::paths::Paths;

/// How often to look for changes that nobody told us of. The database of the service goes to sleep in between.
const PAUSE: Duration = Duration::from_secs(30 * 60);
/// When to try again what did not go out.
const SOON: Duration = Duration::from_secs(60);
/// How often another device may be faster.
const ATTEMPTS: usize = 5;

/// What this computer knows of an account. It stays when the user signs out, so that they need no code to come back.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Known {
    /// Opens the box.
    key: Option<String>,
    epoch: u64,
    /// The service must not bring back an older one.
    version: u64,
    /// As the service has it. Gone when the user signs out.
    #[serde(rename = "box")]
    sealed: Option<String>,
    /// Who was let in. Once there is somebody, nothing that the service says makes this computer let in others.
    members: Vec<Member>,
    /// Not in the box yet.
    changes: Vec<Change>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    /// The account that is signed in.
    account: Option<String>,
    /// The address that the user signed in with.
    email: Option<String>,
    name: String,
    kind: String,
    known: BTreeMap<String, Known>,
    /// The user signed out, and the service does not know yet.
    is_leaving: bool,
}

#[derive(Default)]
struct State {
    saved: Saved,
    /// The open box, with our changes. There is none unless we were let in.
    secrets: Option<Secrets>,
    joining: Option<Joining>,
    questions: u64,
    /// Signing in is on its way, and does not count as done yet.
    is_arriving: bool,
    waiting: Vec<Asking>,
    /// Another device signed this computer out.
    was_turned_out: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Standing {
    SignedOut,
    /// Another device has to let it in.
    Waiting,
    In,
}

/// For clients.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    state: Standing,
    #[serde(rename = "accountID")]
    account: Option<String>,
    email: Option<String>,
    was_turned_out: bool,
    /// The account service has yet to hear that the user signed out.
    is_leaving: bool,
    public_key: String,
    address: String,
    /// To type on another device.
    code: Option<String>,
    members: Vec<Member>,
    /// Those who ask to be let in.
    waiting: Vec<serde_json::Value>,
    /// By account, the epoch of the box whose key we have, also after signing out.
    epochs: BTreeMap<String, u64>,
}

impl std::fmt::Debug for Sharing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sharing")
    }
}

type OwnKeys = Box<dyn Fn() -> Vec<ApiKey> + Send + Sync>;

pub struct Sharing {
    file: PathBuf,
    bus: Bus,
    service: Service,
    device: OnceLock<SecretKey>,
    /// The keys that were entered here before.
    own: OnceLock<OwnKeys>,
    state: Mutex<State>,
    /// One conversation with the service at a time.
    turn: tokio::sync::Mutex<()>,
    question: tokio::sync::Mutex<()>,
    wake: Notify,
    members: watch::Sender<()>,
    misses: Mutex<BTreeMap<String, join::Misses>>,
}

impl Sharing {
    pub fn open(paths: &Paths, bus: Bus, client: reqwest::Client) -> Result<Arc<Self>> {
        let file = paths.data.join("circle.json");
        let saved = match fs::read(&file) {
            Ok(text) => serde_json::from_slice(&text).context("cannot understand circle.json")?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Saved::default(),
            Err(error) => return Err(error.into()),
        };
        let mut state = State { saved, ..State::default() };
        state.look();
        Ok(Arc::new(Self {
            file,
            bus,
            service: Service::new(client),
            device: OnceLock::new(),
            own: OnceLock::new(),
            state: Mutex::new(state),
            turn: tokio::sync::Mutex::default(),
            question: tokio::sync::Mutex::default(),
            wake: Notify::new(),
            members: watch::Sender::default(),
            misses: Mutex::default(),
        }))
    }

    pub fn on_own_keys(&self, own: impl Fn() -> Vec<ApiKey> + Send + Sync + 'static) {
        let _ = self.own.set(Box::new(own));
    }

    /// Whether this computer ever took part. If not, there is no need to have a key for it.
    pub fn is_used(&self) -> bool {
        let saved = &self.state.lock().unwrap().saved;
        saved.account.is_some() || saved.is_leaving
    }

    /// Keeps up with the others from here on.
    pub fn begin(self: &Arc<Self>, device: SecretKey, stop: CancellationToken) {
        if self.device.set(device).is_err() {
            return;
        }
        let sharing = self.clone();
        tokio::spawn(async move {
            loop {
                let is_done = match sharing.sync().await {
                    Ok(()) => true,
                    Err(error) => {
                        tracing::warn!(%error, "cannot share keys with the other devices now");
                        !sharing.has_changes()
                    }
                };
                tokio::select! {
                    () = tokio::time::sleep(if is_done { PAUSE } else { SOON }) => {}
                    () = sharing.wake.notified() => {}
                    () = stop.cancelled() => return,
                }
            }
        });
    }

    fn device(&self) -> Result<&SecretKey> {
        Ok(self.device.get().context("the key of this computer is not there yet")?)
    }

    fn myself(&self) -> Result<Member> {
        let device = self.device()?;
        let Saved { name, kind, .. } = self.state.lock().unwrap().saved.clone();
        let address = text(Correspondent::of(&device.to_bytes()).address());
        Ok(Member { public_key: text(device.public().as_bytes()), address, name, kind })
    }

    /// The keys of the account, if they count here.
    pub fn keys(&self) -> Option<Vec<ApiKey>> {
        self.state.lock().unwrap().secrets.as_ref().map(|secrets| secrets.keys.clone())
    }

    /// Whether a device may control this computer for this account: both have to share its keys.
    pub fn admits(&self, account: &str, device: &str) -> bool {
        let state = self.state.lock().unwrap();
        let is_account = state.saved.account.as_deref() == Some(account);
        is_account && state.secrets.as_ref().is_some_and(|secrets| secrets.has(device))
    }

    /// Hears when that may have changed.
    pub fn members(&self) -> watch::Receiver<()> {
        self.members.subscribe()
    }

    pub fn view(&self) -> Result<View> {
        let me = self.myself()?;
        let state = self.state.lock().unwrap();
        let shown = |one: &Asking| json!({"publicKey": one.public_key, "name": one.name, "kind": one.kind, "request": one.message});
        Ok(View {
            state: state.standing(),
            account: state.saved.account.clone(),
            email: state.saved.email.clone().filter(|_| state.saved.account.is_some()),
            was_turned_out: state.was_turned_out,
            is_leaving: state.saved.is_leaving,
            public_key: me.public_key,
            address: me.address,
            // It is shown until this computer has the keys, or it would look as if the code were void.
            code: state.joining.as_ref().filter(|_| state.secrets.is_none()).map(|joining| joining.code.clone()),
            members: state.secrets.as_ref().map(|secrets| secrets.members.clone()).unwrap_or_default(),
            waiting: state.waiting.iter().map(shown).collect(),
            epochs: state
                .saved
                .known
                .iter()
                .filter(|(_, known)| known.key.is_some())
                .map(|(account, known)| (account.clone(), known.epoch))
                .collect(),
        })
    }

    /// Changes what is remembered, and stores it.
    fn update<T>(&self, change: impl FnOnce(&mut State) -> T) -> Result<T> {
        let mut state = self.state.lock().unwrap();
        let before = state.secrets.clone().unwrap_or_default();
        let stood = (state.saved.account.clone(), state.standing());
        let result = change(&mut state);
        state.look();
        self.save(&state.saved)?;
        let after = state.secrets.clone().unwrap_or_default();
        let is_same = stood == (state.saved.account.clone(), state.standing());
        drop(state);
        self.members.send_replace(());
        if !is_same {
            self.bus.publish(Event::new("account.updated", json!({})));
        }
        if before.keys != after.keys {
            let changed = before.keys.iter().chain(&after.keys).filter(|key| {
                before.keys.iter().find(|one| one.id == key.id) != after.keys.iter().find(|one| one.id == key.id)
            });
            for ApiKey { id, integration, .. } in changed {
                let data = json!({"integrationID": integration, "credentialID": id});
                self.bus.publish(Event::new("credential.updated", data));
            }
            // Which providers and models there are depends on the keys.
            for kind in ["provider.updated", "model.updated"] {
                self.bus.publish(Event::new(kind, json!({})));
            }
        }
        Ok(result)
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

    /// Changes the keys here at once, and tells the others as soon as it can.
    pub fn change(&self, change: Change) -> Result<()> {
        self.update(|state| {
            if let Some(known) = state.known() {
                known.changes.push(change);
            }
        })?;
        self.wake.notify_one();
        Ok(())
    }

    fn has_changes(&self) -> bool {
        self.state.lock().unwrap().known().is_some_and(|known| !known.changes.is_empty())
    }

    /// Signs out here, unless the user is in another account than this one by now.
    fn forget(&self, account: Option<&str>) -> Result<()> {
        self.update(|state| {
            if account.is_some() && state.saved.account.as_deref() != account {
                return;
            }
            if let Some(known) = state.known() {
                known.sealed = None;
                known.changes.clear();
            }
            state.saved.account = None;
            state.saved.email = None;
            state.joining = None;
            state.waiting.clear();
        })
    }

    /// Takes over what others changed, and passes on what was changed here.
    pub async fn sync(&self) -> Result<()> {
        let _turn = self.turn.lock().await;
        self.catch_up().await
    }

    async fn catch_up(&self) -> Result<()> {
        for _ in 0..ATTEMPTS {
            if self.step().await? {
                return Ok(());
            }
        }
        Err(trouble(Trouble::Outdated))
    }

    fn known(&self) -> Option<(String, Known)> {
        let mut state = self.state.lock().unwrap();
        let account = state.saved.account.clone()?;
        Some((account, state.known().cloned().unwrap_or_default()))
    }

    /// Whether there is nothing left to do.
    async fn step(&self) -> Result<bool> {
        let Some((account, mut known)) = self.known() else {
            self.leave().await?;
            return Ok(true);
        };
        let device = self.device()?;
        let have = if known.sealed.is_some() { known.version } else { 0 };
        let stored = match self.service.read(device, have).await {
            Err(Trouble::SignedOut) => {
                self.forget(Some(&account))?;
                self.update(|state| state.was_turned_out = state.saved.account.is_none())?;
                return Ok(true);
            }
            stored => stored.map_err(trouble)?,
        };
        self.state.lock().unwrap().waiting.clone_from(&stored.waiting);
        let Some(mut open) = known.key.as_deref().map(key).transpose()?.map(Key::from_bytes) else {
            return if stored.version == 0 { self.found(&account).await } else { Ok(true) };
        };
        if stored.epoch < known.epoch || stored.version < known.version {
            // Our own copy stays in use.
            return Err(Error::Internal(anyhow::anyhow!("the account service has an older box than before")));
        }
        if stored.epoch > known.epoch {
            let Some(new) = self.new_key(&account, &known, &stored)? else {
                return self.lack_key(&account);
            };
            open = new;
        }
        let edition = Edition { account: &account, epoch: stored.epoch, version: stored.version };
        if let Some(sealed) = stored.sealed {
            let Ok(secrets) = open.open(edition, &bytes(&sealed)?) else { return self.lack_key(&account) };
            let secrets: Secrets = serde_json::from_slice(&secrets).context("cannot understand the box")?;
            known = Known {
                key: Some(text(open.to_bytes())),
                epoch: stored.epoch,
                version: stored.version,
                sealed: Some(sealed),
                members: secrets.members,
                changes: known.changes,
            };
            self.keep(&account, &known, 0)?;
        } else if have != stored.version {
            return Err(Error::Internal(anyhow::anyhow!("the account service holds back the box")));
        }

        let sent = known.changes.len();
        let mut secrets = known.open(&account)?;
        let me = self.myself()?;
        let is_in = secrets.has(&me.public_key);
        if is_in && sent == 0 {
            return Ok(true);
        }
        if !is_in {
            // Whoever has the key was let in.
            secrets.apply(Change::Enter(me));
        }
        known.changes.into_iter().for_each(|change| secrets.apply(change));
        let pass = pass_of(&open, &account, stored.epoch);
        let right = Right::Pass(&pass);
        self.put(&account, right, &open, (stored.epoch, stored.version + 1), &secrets, Next::nobody(), sent).await
    }

    /// The first device of an account makes the box, and puts in the keys it has.
    async fn found(&self, account: &str) -> Result<bool> {
        let keys = self.own.get().map(|own| own()).unwrap_or_default();
        let secrets = Secrets { members: vec![self.myself()?], keys, ..Secrets::default() };
        self.put(account, Right::First, &Key::new(), (1, 1), &secrets, Next::nobody(), 0).await
    }

    /// Stores a box at the service and here. Returns false if another device was faster.
    #[allow(clippy::too_many_arguments)]
    async fn put(
        &self,
        account: &str,
        right: Right<'_>,
        key: &Key,
        (epoch, version): (u64, u64),
        secrets: &Secrets,
        (letters, removed): (BTreeMap<String, String>, Vec<String>),
        sent: usize,
    ) -> Result<bool> {
        let sealed = text(key.seal(Edition { account, epoch, version }, &serde_json::to_vec(secrets)?));
        let pass_hash = text(Sha256::digest(pass_of(key, account, epoch)));
        let next = Next { epoch, version, pass_hash, sealed: sealed.clone(), letters, removed };
        match self.service.write(self.device()?, &next, right).await {
            Ok(()) => {}
            Err(Trouble::Outdated) => return Ok(false),
            Err(other) => return Err(trouble(other)),
        }
        let known = Known {
            key: Some(text(key.to_bytes())),
            epoch,
            version,
            sealed: Some(sealed),
            members: secrets.members.clone(),
            changes: vec![],
        };
        self.keep(account, &known, sent)?;
        Ok(true)
    }

    /// Remembers a box. What was changed here meanwhile is still to be sent, except the first `sent` changes.
    fn keep(&self, account: &str, new: &Known, sent: usize) -> Result<()> {
        self.update(|state| {
            // The user may have signed out while we waited for the service.
            if state.saved.account.as_deref() != Some(account) {
                return;
            }
            let Some(known) = state.known() else { return };
            let changes = known.changes.split_off(sent.min(known.changes.len()));
            *known = Known { changes, ..new.clone() };
        })
    }

    /// The key of a new epoch, if a device that we know wrote it to us.
    fn new_key(&self, account: &str, known: &Known, stored: &Stored) -> Result<Option<Key>> {
        let Some(letter) = &stored.letter else { return Ok(None) };
        let Some(writer) = known.members.iter().find(|member| member.public_key == letter.from) else {
            return Ok(None);
        };
        let reader = Correspondent::of(&self.device()?.to_bytes());
        Ok(reader.read(&key(&writer.address)?, account, stored.epoch, &bytes(&letter.text)?).ok())
    }

    /// The box has a key that nobody gave us. Coming back after signing out, this computer needs a code then.
    fn lack_key(&self, account: &str) -> Result<bool> {
        let is_coming_back = self.update(|state| match state.known() {
            Some(known) if known.sealed.is_none() => {
                known.key = None;
                true
            }
            _ => false,
        })?;
        if !is_coming_back && self.account().as_deref() == Some(account) {
            // Otherwise it would have got the key, or be signed out. Our own copy stays in use.
            return Err(Error::Internal(anyhow::anyhow!("the box has a key that no device of ours made")));
        }
        Ok(true)
    }

    /// Takes a device out. The others get a new key, so that it cannot read what comes next.
    pub async fn remove(&self, device: &str) -> Result<()> {
        let _turn = self.turn.lock().await;
        if device == self.myself()?.public_key {
            return Err(refused("this_device", "sign out to take out the device you are using"));
        }
        for _ in 0..ATTEMPTS {
            self.catch_up().await?;
            let (account, known) = self.taking_part()?;
            let pass = known.pass(&account)?;
            let mut secrets = known.open(&account)?;
            if !secrets.has(device) {
                self.service.turn_out(self.device()?, &pass, device).await.map_err(trouble)?;
                return self.catch_up().await;
            }
            secrets.members.retain(|member| member.public_key != device);
            let (next, right) = ((known.epoch + 1, known.version + 1), Right::Pass(&pass));
            let key = Key::new();
            let letters = self.letters(&account, &key, next.0, &secrets.members)?;
            if self.put(&account, right, &key, next, &secrets, (letters, vec![device.to_owned()]), 0).await? {
                return Ok(());
            }
        }
        Err(trouble(Trouble::Outdated))
    }

    /// Sends the user the code for `start_over`.
    pub async fn mail_start_over(&self) -> Result<()> {
        self.service.mail_start_over(self.device()?).await.map_err(trouble)
    }

    /// Makes a new box, because no device is left that could open the old one. The keys that this device uses go in. All
    /// other devices are signed out, so that lost ones do not go on with the keys of the account.
    pub async fn start_over(&self, code: &str) -> Result<()> {
        let _turn = self.turn.lock().await;
        let (account, known) = self.known().ok_or_else(signed_out)?;
        let sent = known.changes.len();
        let keys = self.keys().or_else(|| self.own.get().map(|own| own())).unwrap_or_default();
        let secrets = Secrets { members: vec![self.myself()?], keys, ..Secrets::default() };
        for _ in 0..ATTEMPTS {
            let stored = self.service.read(self.device()?, 0).await.map_err(trouble)?;
            let next = (stored.epoch + 1, stored.version + 1);
            let right = Right::Mailed(code);
            if self.put(&account, right, &Key::new(), next, &secrets, Next::nobody(), sent).await? {
                return self.update(|state| state.joining = None);
            }
        }
        Err(trouble(Trouble::Outdated))
    }

    /// The key of a new epoch, for everybody in the box. Also for ourselves: we may crash right after.
    fn letters(
        &self,
        account: &str,
        new: &Key,
        epoch: u64,
        members: &[Member],
    ) -> anyhow::Result<BTreeMap<String, String>> {
        let writer = Correspondent::of(&self.device()?.to_bytes());
        let write = |member: &Member| {
            let letter = writer.write(&key(&member.address)?, account, epoch, new)?;
            Ok((member.public_key.clone(), text(letter)))
        };
        members.iter().map(write).collect()
    }

    fn taking_part(&self) -> Result<(String, Known)> {
        let known = self.known().ok_or_else(signed_out)?;
        if known.1.sealed.is_some() { Ok(known) } else { Err(refused("not_let_in", "this device was not let in yet")) }
    }
}

impl Next {
    fn nobody() -> (BTreeMap<String, String>, Vec<String>) {
        Default::default()
    }
}

/// The account service gets the text, and keeps its hash.
fn pass_of(key: &Key, account: &str, epoch: u64) -> String {
    text(key.pass(account, epoch))
}

impl Known {
    fn pass(&self, account: &str) -> anyhow::Result<String> {
        let open = self.key.as_deref().context("there is no key")?;
        Ok(pass_of(&Key::from_bytes(key(open)?), account, self.epoch))
    }

    fn open(&self, account: &str) -> anyhow::Result<Secrets> {
        let (sealed, open) = self.sealed.as_deref().zip(self.key.as_deref()).context("there is no box")?;
        let edition = Edition { account, epoch: self.epoch, version: self.version };
        Ok(serde_json::from_slice(&Key::from_bytes(key(open)?).open(edition, &bytes(sealed)?)?)?)
    }
}

impl State {
    fn standing(&self) -> Standing {
        match (&self.saved.account, &self.secrets) {
            (None, _) => Standing::SignedOut,
            _ if self.is_arriving => Standing::SignedOut,
            (Some(_), None) => Standing::Waiting,
            (Some(_), Some(_)) => Standing::In,
        }
    }

    fn known(&mut self) -> Option<&mut Known> {
        Some(self.saved.known.entry(self.saved.account.clone()?).or_default())
    }

    /// Opens the box again after a change.
    fn look(&mut self) {
        let Some(account) = self.saved.account.clone() else {
            self.secrets = None;
            return;
        };
        let Some(known) = self.saved.known.get(&account).filter(|known| known.sealed.is_some()) else {
            self.secrets = None;
            return;
        };
        let secrets = known.open(&account).map(|mut secrets| {
            known.changes.iter().cloned().for_each(|change| secrets.apply(change));
            secrets
        });
        self.secrets = secrets.inspect_err(|error| tracing::error!(%error, "cannot open the keys of the account")).ok();
    }
}

fn refused(kind: &'static str, message: impl Into<String>) -> Error {
    Error::Invalid { message: message.into(), kind: Some(kind), field: None }
}

pub fn signed_out() -> Error {
    refused("signed_out", "this computer is in no account")
}

fn trouble(trouble: Trouble) -> Error {
    match trouble {
        Trouble::SignedOut => signed_out(),
        Trouble::Unknown => refused("not_asking", "no device asks with this code"),
        Trouble::NotLetIn => refused("not_let_in", trouble.to_string()),
        Trouble::TooManyMails => refused("too_many_mails", trouble.to_string()),
        Trouble::TooMany => refused("too_many_computers", trouble.to_string()),
        Trouble::Clock => refused("clock", trouble.to_string()),
        Trouble::TooOften => refused("rate_limited", trouble.to_string()),
        Trouble::NoAddress => refused("invalid_email", trouble.to_string()),
        Trouble::WrongCode => refused("invalid_code", trouble.to_string()),
        Trouble::OldCode => refused("code_expired", trouble.to_string()),
        Trouble::TooManyCodes => refused("too_many_attempts", trouble.to_string()),
        Trouble::Unreachable | Trouble::Outdated | Trouble::Other(_) => {
            Error::Unavailable { message: trouble.to_string(), service: "account" }
        }
    }
}
