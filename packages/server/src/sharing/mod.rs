//! The devices of an account share their API keys, and nobody else can read them, not even the account service. The crate
//! `circle` has the encryption. Here is what this computer remembers, and how it keeps up with the others.
//!
//! While it is signed in and was let in, the providers of the account count before its own. The user chooses which of its
//! own go into the account.

mod join;
mod login;
mod secrets;
mod service;

use std::collections::{BTreeMap, BTreeSet};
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
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use self::join::{Joining, vouched};
pub use self::login::{Device, User};
pub use self::secrets::{ApiKey, Member, Offer, Own, Secrets};
use self::service::Trouble;
pub use self::service::{ANSWER, url};
use self::service::{Asking, Next, Right, Service, Stored, bytes, key, text};
use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::model::custom::Custom;
use crate::paths::Paths;

/// How often to look for changes that nobody told us of. The database of the service goes to sleep in between.
const PAUSE: Duration = Duration::from_secs(30 * 60);
/// When to try again if the service did not answer.
const SOON: Duration = Duration::from_secs(60);
/// How often another device may be faster.
const ATTEMPTS: usize = 5;

/// What this computer knows of an account. It stays when the user signs out, so that they need no code to come back.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Known {
    /// Opens the box. The first device keeps it before it sends the box, in case the answer gets lost. The version is zero
    /// until then.
    key: Option<String>,
    epoch: u64,
    /// The service must not bring back an older one.
    version: u64,
    /// As the service has it. Gone when the user signs out.
    #[serde(rename = "box")]
    sealed: Option<String>,
    /// Who was let in. Once there is somebody, nothing that the service says makes this computer let in others.
    members: Vec<Member>,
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
    /// The user has yet to say which providers of this computer go into the account.
    is_unasked: bool,
    /// Providers of this computer that do not count until the user signs out, because the account had them. Without this,
    /// they would be back as soon as somebody removes them from the account.
    put_aside: BTreeSet<String>,
}

#[derive(Default)]
struct State {
    saved: Saved,
    /// The open box. There is none unless we were let in.
    secrets: Option<Secrets>,
    joining: Option<Joining>,
    questions: u64,
    /// Signing in is on its way, and does not count as done yet.
    is_arriving: bool,
    waiting: Vec<Asking>,
    /// Whether the account's devices can reach this computer, as the service said last. None before it did.
    is_listed: Option<bool>,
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
    waiting: Vec<Value>,
    /// What the user has yet to decide about.
    offers: Vec<Offer>,
    /// By account, the epoch of the box whose key we have, also after signing out.
    epochs: BTreeMap<String, u64>,
}

impl std::fmt::Debug for Sharing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sharing")
    }
}

type FindOwn = Box<dyn Fn() -> Own + Send + Sync>;

pub struct Sharing {
    file: PathBuf,
    bus: Bus,
    service: Service,
    device: OnceLock<SecretKey>,
    /// What was entered here.
    own: OnceLock<FindOwn>,
    state: Mutex<State>,
    /// One conversation with the service at a time.
    turn: tokio::sync::Mutex<()>,
    question: tokio::sync::Mutex<()>,
    changes: watch::Sender<()>,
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
            changes: watch::Sender::default(),
        }))
    }

    pub fn on_own(&self, own: impl Fn() -> Own + Send + Sync + 'static) {
        let _ = self.own.set(Box::new(own));
    }

    fn own(&self) -> Own {
        self.own.get().map(|own| own()).unwrap_or_default()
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
                let pause = match sharing.sync().await {
                    Ok(()) => PAUSE,
                    Err(error) => {
                        tracing::warn!(%error, "cannot share keys with the other devices now");
                        // Asking a service that is out of reach keeps nothing awake.
                        if matches!(error, Error::Unavailable { .. }) { SOON } else { PAUSE }
                    }
                };
                tokio::select! {
                    () = tokio::time::sleep(pause) => {}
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

    /// The providers of the account that were added by their address.
    pub fn endpoints(&self) -> BTreeMap<String, Custom> {
        let state = self.state.lock().unwrap();
        let endpoints = state.secrets.iter().flat_map(|secrets| &secrets.endpoints);
        let read = |(id, endpoint): (&String, &Value)| {
            let endpoint = Custom::deserialize(endpoint);
            let endpoint =
                endpoint.inspect_err(|error| tracing::warn!(id, %error, "cannot use a provider of the account"));
            Some((id.clone(), endpoint.ok()?))
        };
        endpoints.filter_map(read).collect()
    }

    /// Whether this provider comes from the account.
    pub fn provides(&self, provider: &str) -> bool {
        self.state.lock().unwrap().secrets.as_ref().is_some_and(|secrets| secrets.provides(provider))
    }

    /// Whether what this computer has for a provider counts.
    pub fn uses_own(&self, provider: &str) -> bool {
        let state = self.state.lock().unwrap();
        let Some(secrets) = &state.secrets else { return true };
        !secrets.provides(provider) && !state.saved.put_aside.contains(provider)
    }

    /// Whether a device may control this computer for this account: both have to share its keys.
    pub fn admits(&self, account: &str, device: &str) -> bool {
        let state = self.state.lock().unwrap();
        let is_account = state.saved.account.as_deref() == Some(account);
        is_account && state.secrets.as_ref().is_some_and(|secrets| secrets.has(device))
    }

    /// Whether the account's devices see this computer among those that they can reach, as the service said last.
    pub fn is_listed(&self) -> Option<bool> {
        self.state.lock().unwrap().is_listed
    }

    /// Hears when something may have changed.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changes.subscribe()
    }

    /// Shows the service that we have the key of the box. Empty if we do not.
    fn pass(&self) -> Result<String> {
        Ok(self.known().map(|(account, known)| known.pass(&account)).transpose()?.unwrap_or_default())
    }

    pub fn view(&self) -> Result<View> {
        let me = self.myself()?;
        let own = self.own();
        let state = self.state.lock().unwrap();
        let account = state.secrets.as_ref().filter(|_| state.saved.is_unasked && state.standing() == Standing::In);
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
            offers: account.map(|account| own.offers(account)).unwrap_or_default(),
            epochs: state
                .saved
                .known
                .iter()
                .filter(|(_, known)| known.key.is_some() && known.version > 0)
                .map(|(account, known)| (account.clone(), known.epoch))
                .collect(),
        })
    }

    /// Changes what is remembered, and stores it.
    fn update<T>(&self, change: impl FnOnce(&mut State) -> T) -> Result<T> {
        let mut state = self.state.lock().unwrap();
        let keys = |state: &State| state.secrets.as_ref().map(|secrets| secrets.keys.clone()).unwrap_or_default();
        let others = |state: &State| {
            let endpoints = state.secrets.as_ref().map(|secrets| secrets.endpoints.clone());
            (endpoints, state.saved.put_aside.clone())
        };
        let stands = |state: &State| (state.saved.account.clone(), state.standing(), state.saved.is_unasked);
        let (before, had, stood) = (keys(&state), others(&state), stands(&state));
        let result = change(&mut state);
        state.look();
        self.save(&state.saved)?;
        let (after, has) = (keys(&state), others(&state));
        let is_same = stood == stands(&state);
        drop(state);
        self.changes.send_replace(());
        if !is_same {
            self.bus.publish(Event::new("account.updated", json!({})));
        }
        if before != after || had != has {
            let changed = before
                .iter()
                .chain(&after)
                .filter(|key| before.iter().find(|one| one.id == key.id) != after.iter().find(|one| one.id == key.id));
            for ApiKey { id, integration, .. } in changed {
                let data = json!({"integrationID": integration, "credentialID": id});
                self.bus.publish(Event::new("credential.updated", data));
            }
            // Which providers and models there are depends on this.
            for kind in ["integration.updated", "provider.updated", "model.updated"] {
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

    /// Changes what is in the box. That needs the service: a change that only this computer knows would be lost when the user
    /// signs out.
    pub async fn edit(&self, change: impl Fn(&mut Secrets) + Send + Sync) -> Result<()> {
        let _turn = self.turn.lock().await;
        for _ in 0..ATTEMPTS {
            self.catch_up().await?;
            let (account, known) = self.taking_part()?;
            let mut secrets = known.open(&account)?;
            change(&mut secrets);
            if self.put_next(&account, &known, &secrets).await? {
                return Ok(());
            }
        }
        Err(trouble(Trouble::Outdated))
    }

    /// Puts these providers of this computer into the account, which is also the answer to `offers`.
    pub async fn share(&self, chosen: &[String]) -> Result<()> {
        let own = self.own();
        let has = own.ids().map(str::to_owned).collect::<Vec<_>>();
        let chosen: Vec<_> = has.into_iter().filter(|id| chosen.contains(id)).collect();
        if !chosen.is_empty() {
            self.edit(|account| chosen.iter().for_each(|provider| own.put(provider, account))).await?;
        }
        self.update(|State { saved, secrets, .. }| {
            if let Some(account) = secrets {
                let aside = own.ids().filter(|id| account.provides(id)).map(str::to_owned);
                saved.put_aside.extend(aside);
                saved.is_unasked = false;
            }
        })
    }

    /// The user has just entered this provider for this computer only.
    pub fn use_own(&self, provider: &str) -> Result<()> {
        self.update(|state| {
            state.saved.put_aside.remove(provider);
        })
    }

    /// Takes over what others changed.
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
        let saved = &self.state.lock().unwrap().saved;
        let account = saved.account.clone()?;
        let known = saved.known.get(&account).cloned().unwrap_or_default();
        Some((account, known))
    }

    /// Whether there is nothing left to do.
    async fn step(&self) -> Result<bool> {
        let Some((account, mut known)) = self.known() else {
            self.leave().await?;
            return Ok(true);
        };
        let have = if known.sealed.is_some() { known.version } else { 0 };
        let stored = match self.service.read(self.device()?, &known.pass(&account)?, have).await {
            Err(Trouble::SignedOut) => {
                self.update(|state| {
                    if state.saved.account.as_ref() == Some(&account) {
                        state.forget();
                        state.was_turned_out = true;
                    }
                })?;
                return Ok(true);
            }
            stored => stored.map_err(trouble)?,
        };
        {
            let mut state = self.state.lock().unwrap();
            state.waiting.clone_from(&stored.waiting);
            state.is_listed = Some(stored.is_listed);
        }
        self.changes.send_replace(());
        if stored.version == 0 && known.version == 0 {
            return self.found(&account, known).await;
        }
        let Some(mut open) = known.key()? else { return Ok(true) };
        if stored.epoch < known.epoch || stored.version < known.version {
            // Our own copy stays in use.
            return Err(Error::Internal(anyhow::anyhow!("the account service has an older box than before")));
        }
        let is_new_key = stored.epoch > known.epoch;
        if is_new_key {
            let Some(new) = self.new_key(&account, &known, &stored)? else { return self.lack_key(&account) };
            open = new;
        }
        let edition = Edition { account: &account, epoch: stored.epoch, version: stored.version };
        if let Some(sealed) = stored.sealed {
            let Ok(secrets) = open.open(edition, &bytes(&sealed)?) else {
                if is_new_key || known.sealed.is_none() {
                    return self.lack_key(&account);
                }
                return Err(Error::Internal(anyhow::anyhow!("the box does not open with the key of the account")));
            };
            let secrets: Secrets = serde_json::from_slice(&secrets).context("cannot understand the box")?;
            known = Known {
                key: Some(text(open.to_bytes())),
                epoch: stored.epoch,
                version: stored.version,
                sealed: Some(sealed),
                members: secrets.members,
            };
            self.keep(&account, &known)?;
        } else if have != stored.version {
            return Err(Error::Internal(anyhow::anyhow!("the account service holds back the box")));
        }

        let mut secrets = known.open(&account)?;
        let me = self.myself()?;
        if secrets.has(&me.public_key) {
            // With the new key the service also tells who waits.
            return Ok(!is_new_key);
        }
        // Whoever has the key was let in.
        secrets.enter(me);
        self.put_next(&account, &known, &secrets).await
    }

    /// The first device of an account makes the box.
    async fn found(&self, account: &str, known: Known) -> Result<bool> {
        let key = known.key()?.unwrap_or_else(Key::new);
        self.keep(account, &Known { key: Some(text(key.to_bytes())), epoch: 1, ..Known::default() })?;
        let secrets = Secrets { members: vec![self.myself()?], ..Secrets::default() };
        self.put(account, Right::First, &key, (1, 1), &secrets, Next::nobody()).await
    }

    /// Stores the next version of a box with the same key.
    async fn put_next(&self, account: &str, known: &Known, secrets: &Secrets) -> Result<bool> {
        let (pass, key) = (known.pass(account)?, known.key()?.context("there is no key")?);
        let next = (known.epoch, known.version + 1);
        self.put(account, Right::Pass(&pass), &key, next, secrets, Next::nobody()).await
    }

    /// Stores a box at the service and here. Returns false if another device was faster.
    async fn put(
        &self,
        account: &str,
        right: Right<'_>,
        key: &Key,
        (epoch, version): (u64, u64),
        secrets: &Secrets,
        (letters, removed): (BTreeMap<String, String>, Vec<String>),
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
        };
        self.keep(account, &known)?;
        Ok(true)
    }

    /// Remembers a box, unless the user signed out while we waited for the service.
    fn keep(&self, account: &str, new: &Known) -> Result<()> {
        self.update(|state| {
            if state.saved.account.as_deref() == Some(account) {
                state.saved.known.insert(account.to_owned(), new.clone());
            }
        })
    }

    /// The key of a new epoch, if a device wrote it to us that we know, or that one we know let in.
    fn new_key(&self, account: &str, known: &Known, stored: &Stored) -> Result<Option<Key>> {
        let Some(letter) = &stored.letter else { return Ok(None) };
        let writer = known.members.iter().find(|member| member.public_key == letter.from);
        let address = match writer {
            Some(writer) => key(&writer.address)?,
            None => match vouched(letter, account, known) {
                Some(address) => address,
                None => return Ok(None),
            },
        };
        let reader = Correspondent::of(&self.device()?.to_bytes());
        Ok(reader.read(&address, account, stored.epoch, &bytes(&letter.text)?).ok())
    }

    /// The box has a key that nobody gave us. Like a new device, this computer needs a code then.
    fn lack_key(&self, account: &str) -> Result<bool> {
        self.keep(account, &Known::default())?;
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
            secrets.leave(device);
            let (next, right) = ((known.epoch + 1, known.version + 1), Right::Pass(&pass));
            let key = Key::new();
            let letters = self.letters(&account, &key, next.0, &secrets.members)?;
            if self.put(&account, right, &key, next, &secrets, (letters, vec![device.to_owned()])).await? {
                return Ok(());
            }
        }
        Err(trouble(Trouble::Outdated))
    }

    /// Sends the user the code for `start_over`.
    pub async fn mail_start_over(&self) -> Result<()> {
        self.service.mail_start_over(self.device()?).await.map_err(trouble)
    }

    /// Makes a new box, because no device is left that could open the old one. All other
    /// devices are signed out, so that lost ones do not go on with the keys of the account.
    pub async fn start_over(&self, code: &str) -> Result<()> {
        let _turn = self.turn.lock().await;
        let account = self.account().ok_or_else(signed_out)?;
        let had = self.state.lock().unwrap().secrets.clone();
        let is_unasked = had.is_none();
        let secrets = Secrets { members: vec![self.myself()?], ..had.unwrap_or_default() };
        for _ in 0..ATTEMPTS {
            let stored = self.service.read(self.device()?, "", 0).await.map_err(trouble)?;
            let next = (stored.epoch + 1, stored.version + 1);
            let right = Right::Mailed(code);
            if self.put(&account, right, &Key::new(), next, &secrets, Next::nobody()).await? {
                return self.update(|state| {
                    state.joining = None;
                    state.saved.is_unasked |= is_unasked;
                });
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
    fn key(&self) -> anyhow::Result<Option<Key>> {
        Ok(self.key.as_deref().map(key).transpose()?.map(Key::from_bytes))
    }

    /// Empty without a key.
    fn pass(&self, account: &str) -> anyhow::Result<String> {
        Ok(self.key()?.map(|key| pass_of(&key, account, self.epoch)).unwrap_or_default())
    }

    fn open(&self, account: &str) -> anyhow::Result<Secrets> {
        let (sealed, open) = self.sealed.as_deref().zip(self.key()?).context("there is no box")?;
        let edition = Edition { account, epoch: self.epoch, version: self.version };
        Ok(serde_json::from_slice(&open.open(edition, &bytes(sealed)?)?)?)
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

    /// The user is signed out. The key of the box stays, so that they need no code to come back.
    fn forget(&mut self) {
        if let Some(known) = self.saved.account.take().and_then(|account| self.saved.known.get_mut(&account)) {
            known.sealed = None;
        }
        self.saved.email = None;
        self.joining = None;
        self.waiting.clear();
        self.is_listed = None;
    }

    /// Opens the box again after a change.
    fn look(&mut self) {
        let known = self.saved.account.as_ref().and_then(|account| Some((account, self.saved.known.get(account)?)));
        let secrets = known.filter(|(_, known)| known.sealed.is_some()).map(|(account, known)| known.open(account));
        let secrets = secrets.transpose();
        self.secrets =
            secrets.inspect_err(|error| tracing::error!(%error, "cannot open the keys of the account")).ok().flatten();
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
