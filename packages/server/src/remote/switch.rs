//! Remote control is on exactly while the account lists this computer among those that its devices can reach. Either side
//! may change without the other: the user turns it off here without a network, or takes the computer off on their phone.

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::{Remote, Status};
use crate::error::Result;
use crate::sharing::signed_out;

/// How often to look at the list. The database of the account service goes to sleep in between. Nobody gets in meanwhile
/// who should not: for a computer that is off the list there are no new credentials.
const PAUSE: Duration = Duration::from_secs(30 * 60);

impl Remote {
    /// For the account that this computer is in. As long as it does not have the keys of the account, it stays off, and
    /// goes on by itself once another device let this computer in (`resume`).
    pub async fn allow(&self) -> Result<Status> {
        let _switch = self.switch.lock().await;
        let account = self.sharing.account().ok_or_else(signed_out)?;
        if self.sharing.keys().is_none() {
            self.postpone(account.clone()).await?;
            // Unless that happened just now.
            if self.sharing.keys().is_none() {
                return self.status().await;
            }
        }
        self.sharing.list().await?;
        self.was_removed.store(false, Relaxed);
        self.turn(Some(account)).await
    }

    /// Turns it on again after the user signed out and in, but not before this computer has the keys of the account.
    pub async fn resume(&self) -> Result<()> {
        let Some(account) = self.sharing.account().filter(|_| self.sharing.keys().is_some()) else { return Ok(()) };
        if self.is_paused_for(&account).await? {
            self.allow().await?;
        }
        Ok(())
    }

    /// Off at once, whatever the network does.
    pub async fn forbid(&self) -> Result<Status> {
        self.was_removed.store(false, Relaxed);
        let status = self.turn(None).await?;
        let _switch = self.switch.lock().await;
        if self.sharing.account().is_some()
            && let Err(error) = self.sharing.unlist().await
        {
            tracing::warn!(%error, "this computer is still on the list of the account");
        }
        Ok(status)
    }

    pub(super) async fn keep_up(self: Arc<Self>, stop: CancellationToken) {
        let mut account = self.sharing.account();
        let mut changes = self.sharing.members();
        let mut pause = tokio::time::interval(PAUSE);
        loop {
            let done = tokio::select! {
                _ = pause.tick() => match self.compare().await {
                    Ok(()) => self.resume().await,
                    failed => failed,
                },
                _ = changes.changed() => {
                    let before = std::mem::replace(&mut account, self.sharing.account());
                    if before.is_some() && before != account { self.lock_out(before).await } else { self.resume().await }
                }
                () = stop.cancelled() => return,
            };
            if let Err(error) = done {
                tracing::warn!(%error, "cannot compare remote control with the list of the account");
            }
        }
    }

    /// The computer is not in this account any more.
    async fn lock_out(&self, account: Option<String>) -> Result<()> {
        let _switch = self.switch.lock().await;
        if self.status().await?.owner == account {
            self.turn(None).await?;
        }
        Ok(())
    }

    /// Follows the list, or puts it right if this computer should not be on it.
    pub async fn compare(&self) -> Result<()> {
        let _switch = self.switch.lock().await;
        if self.sharing.account().is_none() {
            return Ok(());
        }
        let is_listed = self.sharing.is_listed().await?;
        let account = self.sharing.account();
        let is_on = self.status().await?.owner.is_some();
        if account.is_some() && is_on && !is_listed {
            self.turn(None).await?;
            self.was_removed.store(true, Relaxed);
        } else if account.is_some() && !is_on && is_listed {
            self.sharing.unlist().await?;
        }
        Ok(())
    }
}
