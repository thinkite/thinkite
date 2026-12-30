//! The account that this computer is in, once for all programs on it: `thinkite login` and the app use the same server.
//!
//! The user signs in with their email address, with Google or Apple (`browser.rs`), or on a web page (`command.rs`). The session that they get only serves to put
//! this computer into the account. From then on it speaks for itself with its key.

use std::sync::Arc;
use std::time::Duration;

use iroh::PublicKey;
use serde::Serialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::service::{Device, Trouble, User};
use super::{Remote, text};
use crate::computer;
use crate::error::{Error, Result};

/// How often to look whether another device signed this computer out. The database of the service sleeps in between.
const PAUSE: Duration = Duration::from_secs(30 * 60);
/// When to try again if the service did not answer.
const SOON: Duration = Duration::from_secs(60);

/// For clients.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    #[serde(rename = "accountID")]
    account: Option<String>,
    email: Option<String>,
    public_key: String,
    /// Whether the devices of the account can connect.
    listening: bool,
    /// Another device signed this computer out.
    was_turned_out: bool,
    /// The account service has yet to hear that the user signed out.
    is_leaving: bool,
}

impl Remote {
    pub async fn view(&self) -> Result<View> {
        let mut state = self.state.lock().await;
        let state = self.load(&mut state)?;
        Ok(View {
            account: state.saved.owner.clone(),
            email: state.saved.email.clone(),
            public_key: text(state.secret.public().as_bytes()),
            listening: state.door.is_some(),
            was_turned_out: state.was_turned_out,
            is_leaving: state.saved.is_leaving,
        })
    }

    /// Keeps up with the account service from here on.
    pub(super) fn follow(self: Arc<Self>, stop: CancellationToken) {
        tokio::spawn(async move {
            loop {
                // Without the file nobody ever signed in.
                let result = if self.file.exists() { self.sync().await } else { Ok(()) };
                let pause = match result {
                    Ok(()) => PAUSE,
                    Err(error) => {
                        tracing::warn!(%error, "cannot ask the account service now");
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

    /// Sends a code to an email address. It makes the account if there is none.
    pub async fn mail_code(&self, email: &str) -> Result<()> {
        Ok(self.service.mail_code(email).await?)
    }

    pub async fn sign_in_by_mail(&self, email: &str, code: &str) -> Result<()> {
        let (session, user) = self.service.check_code(email, code, &computer::name().await).await?;
        self.sign_in(user, Some(&session)).await
    }

    pub(super) async fn sign_in_by_browser(&self, code: &str, secret: &str) -> Result<()> {
        let (session, user) = self.service.check_browser(code, secret, &computer::name().await).await?;
        self.sign_in(user, Some(&session)).await
    }

    /// Without a session, the account service has put this computer into the account already.
    pub async fn sign_in(&self, user: User, session: Option<&str>) -> Result<()> {
        // Not while something else is on its way to the service, such as that this computer left.
        let _turn = self.turn.lock().await;
        if let Some(session) = session {
            let mut entry = self.prove(&format!("registration-v1\n{}", user.id)).await?;
            entry["name"] = computer::name().await.into();
            entry["kind"] = computer::kind().await.into();
            self.service.enter(session, &self.key().await?, &entry).await?;
        }
        self.settle(Some(user), false, false).await?;
        if let Some(session) = session
            && let Err(error) = self.service.end(session).await
        {
            tracing::warn!(%error, "a session that is not needed any more goes on");
        }
        Ok(())
    }

    /// Nobody gets in from here on, whatever the network does.
    pub async fn sign_out(&self) -> Result<()> {
        self.settle(None, true, false).await?;
        if let Err(error) = self.sync().await {
            tracing::warn!(%error, "the account service does not know yet that this computer signed out");
        }
        Ok(())
    }

    /// Tells the service that this computer left, or hears whether it is still in the account.
    async fn sync(&self) -> Result<()> {
        if self.view().await?.account.is_some() {
            return match self.devices().await {
                Err(Error::Invalid { kind: Some("signed_out"), .. }) => Ok(()),
                result => result.map(|_| ()),
            };
        }
        let _turn = self.turn.lock().await;
        let view = self.view().await?;
        if view.is_leaving && view.account.is_none() {
            self.service.leave(&self.prove("leave-v1").await?).await?;
            self.settle(None, false, false).await?;
        }
        Ok(())
    }

    /// Where the account is signed in, this computer first.
    pub async fn devices(&self) -> Result<Vec<Device>> {
        let _turn = self.turn.lock().await;
        if self.view().await?.account.is_none() {
            return Err(Trouble::SignedOut.into());
        }
        let devices = self.service.devices(&self.key().await?).await;
        // The user may have signed out meanwhile.
        if matches!(devices, Err(Trouble::SignedOut)) && self.view().await?.account.is_some() {
            self.settle(None, false, true).await?;
        }
        let mut devices = devices?;
        devices.sort_by_key(|device| !device.current);
        Ok(devices)
    }

    /// Signs another device out.
    pub async fn remove(&self, device: &str) -> Result<()> {
        Ok(self.service.remove(&self.key().await?, device).await?)
    }

    pub(super) async fn credential(&self, host: &PublicKey) -> Result<String> {
        Ok(self.service.credential(&self.key().await?, &text(host.as_bytes())).await?)
    }

    pub async fn set_push_address(&self, address: &Value) -> Result<()> {
        Ok(self.service.set_push_address(&self.key().await?, address).await?)
    }

    /// Shows the service that this computer has the key it is known by. `what` it is for keeps it from being used for more.
    pub async fn prove(&self, what: &str) -> Result<Value> {
        let secret = self.key().await?;
        let (public_key, issued_at) = (text(secret.public().as_bytes()), crate::id::now() / 1000);
        let signed = format!("thinkite-computer-{what}\n{public_key}\n{issued_at}");
        let signature = text(secret.sign(signed.as_bytes()).to_bytes());
        Ok(json!({"publicKey": public_key, "issuedAt": issued_at, "signature": signature}))
    }
}
