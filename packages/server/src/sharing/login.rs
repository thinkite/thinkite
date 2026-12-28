//! Puts this computer into an account, once for all programs on it: `thinkite login` and the app use the same server.
//!
//! The user signs in with their email address, or on a web page (`remote/command.rs`). The session that they get only
//! serves to name this computer to the account service. From then on the computer speaks for itself with its key.

use std::sync::Arc;

use circle::Newcomer;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::service::{Trouble, text};
use super::{Correspondent, Member, Saved, Sharing, signed_out, trouble};
use crate::computer;
use crate::error::Result;

#[derive(Debug, Clone, Deserialize)]
pub struct User {
    pub id: String,
    pub email: String,
}

/// Where the account is signed in.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// The public key, or the ID of a session.
    id: String,
    public_key: Option<String>,
    name: Option<String>,
    platform: Option<String>,
    /// None for one that has the keys, but is signed out.
    created_at: Option<String>,
    current: bool,
    /// Whether it has the keys. This computer cannot tell unless it has them too.
    #[serde(default)]
    is_in: Option<bool>,
    #[serde(default)]
    is_asking: bool,
}

impl Sharing {
    /// Sends a code to an email address. It makes the account if there is none.
    pub async fn mail_code(&self, email: &str) -> Result<()> {
        self.service.mail_code(email).await.map_err(trouble)
    }

    pub async fn sign_in_by_mail(self: &Arc<Self>, email: &str, code: &str) -> Result<()> {
        let (session, user) = self.service.check_code(email, code).await.map_err(trouble)?;
        self.sign_in(user, Some(&session)).await
    }

    /// Without a session, the account service has to know this computer already.
    pub async fn sign_in(self: &Arc<Self>, user: User, session: Option<&str>) -> Result<()> {
        let (name, kind) = (computer::name().await, computer::kind().await.to_owned());
        {
            // Not while something else is on its way to the service, such as that this computer left.
            let _turn = self.turn.lock().await;
            if let Some(session) = session {
                let mut entry = self.registration(&user.id, &name, &kind)?;
                entry["address"] = text(Correspondent::of(&self.device()?.to_bytes()).address()).into();
                entry["isTied"] = false.into();
                self.service.enter(session, self.device()?, &entry).await.map_err(trouble)?;
            }
            if self.account().is_some_and(|account| account != user.id) {
                self.forget(None)?;
            }
            self.update(|state| {
                let known = std::mem::take(&mut state.saved.known);
                state.saved =
                    Saved { account: Some(user.id), email: Some(user.email), name, kind, known, is_leaving: false };
                state.joining = state.joining.take().filter(|joining| joining.question.is_none());
                state.is_left_behind = false;
                state.was_turned_out = false;
                state.is_arriving = true;
            })?;
        }
        let done = self.arrive(session).await;
        self.update(|state| state.is_arriving = false)?;
        done
    }

    /// The account service knows this computer now. Finds out whether another device has to let it in.
    async fn arrive(self: &Arc<Self>, session: Option<&str>) -> Result<()> {
        if let Some(session) = session
            && let Err(error) = self.service.end(session).await
        {
            tracing::warn!(%error, "a session that is not needed any more goes on");
        }
        if let Err(error) = self.sync().await {
            // The user is signed in all the same, and gets a code once the service answers.
            tracing::warn!(%error, "cannot share keys with the other devices now");
            self.wake.notify_one();
            return Ok(());
        }
        let code = {
            let mut state = self.state.lock().unwrap();
            if state.secrets.is_some() {
                state.joining = None;
                return Ok(());
            }
            state.joining.as_ref().map_or_else(Newcomer::code, |joining| joining.code.clone())
        };
        self.start_joining(code).await
    }

    /// The keys of the account are gone from here at once, whatever the network does.
    pub async fn sign_out(&self) -> Result<()> {
        self.forget(None)?;
        self.update(|state| {
            state.saved.is_leaving = true;
            state.was_turned_out = false;
        })?;
        if let Err(error) = self.sync().await {
            tracing::warn!(%error, "the account service does not know yet that this computer signed out");
        }
        Ok(())
    }

    /// Tells the service that this computer is in no account, if it does not know yet.
    pub(super) async fn leave(&self) -> Result<()> {
        if self.state.lock().unwrap().saved.is_leaving {
            self.service.leave(self.device()?).await.map_err(trouble)?;
            self.update(|state| state.saved.is_leaving = false)?;
        }
        Ok(())
    }

    /// The account that this computer is in.
    pub fn account(&self) -> Option<String> {
        self.state.lock().unwrap().saved.account.clone()
    }

    /// Whether the account's devices see this computer on their list of those that they can reach.
    pub async fn is_listed(&self) -> Result<bool> {
        let me = self.myself()?.public_key;
        Ok(self.service.computers(self.device()?).await.map_err(trouble)?.contains(&me))
    }

    pub async fn list(&self) -> Result<()> {
        let account = self.account().ok_or_else(signed_out)?;
        let entry = self.registration(&account, &computer::name().await, computer::kind().await)?;
        self.service.list(self.device()?, &entry).await.map_err(trouble)
    }

    pub async fn unlist(&self) -> Result<()> {
        self.service.unlist(self.device()?).await.map_err(trouble)
    }

    /// Those that ask to be let in come first, then this computer.
    pub async fn devices(&self) -> Result<Vec<Device>> {
        let mut devices = match self.service.devices(self.device()?).await {
            Err(Trouble::SignedOut) => {
                self.sync().await?;
                return Err(signed_out());
            }
            devices => devices.map_err(trouble)?,
        };
        let state = self.state.lock().unwrap();
        for device in &mut devices {
            let Some(key) = &device.public_key else {
                device.is_in = Some(false);
                continue;
            };
            device.is_in = state.secrets.as_ref().map(|secrets| secrets.has(key));
            device.is_asking = state.waiting.iter().any(|one| one.public_key == *key);
        }
        for Member { public_key, name, .. } in state.secrets.iter().flat_map(|secrets| &secrets.members) {
            if !devices.iter().any(|device| device.public_key.as_ref() == Some(public_key)) {
                devices.push(Device {
                    id: public_key.clone(),
                    public_key: Some(public_key.clone()),
                    name: Some(name.clone()),
                    platform: None,
                    created_at: None,
                    current: false,
                    is_in: Some(true),
                    is_asking: false,
                });
            }
        }
        devices.sort_by_key(|device| (!device.is_asking, !device.current));
        Ok(devices)
    }

    /// With the proof that this computer has the key it is to be known by. Only the account that it names can use it.
    fn registration(&self, account: &str, name: &str, kind: &str) -> Result<Value> {
        let device = self.device()?;
        let now = crate::id::now() / 1000;
        let signed =
            format!("thinkite-computer-registration-v1\n{account}\n{}\n{now}", text(device.public().as_bytes()));
        let signature = text(device.sign(signed.as_bytes()).to_bytes());
        Ok(json!({"name": name, "kind": kind, "issuedAt": now, "signature": signature}))
    }
}
