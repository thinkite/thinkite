//! Knows which devices are in, and until when.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use iroh::PublicKey;
use iroh::endpoint::Connection;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};

use super::credential::{Expected, Refusal, check};
use super::text;
use crate::id;
use crate::sharing::Sharing;

/// A phone that wakes up opens all its connections at once, and the one with the credential may not be the first.
const PATIENCE: Duration = Duration::from_secs(5);
/// While the computer sleeps timers stand still, so the clock is looked at now and then.
const GLANCE: Duration = Duration::from_secs(20);
/// The code that a connection is closed with when its device may not be here.
const UNAUTHENTICATED: u32 = 1;

pub fn refuse(connection: &Connection, refusal: Refusal) {
    connection.close(UNAUTHENTICATED.into(), refusal.name().as_bytes());
}

/// Until when a device may stay, or why it had to leave.
type Stay = Result<i64, Refusal>;

#[derive(Debug, Clone)]
pub struct Gate(Arc<Inner>);

#[derive(Debug)]
struct Inner {
    owner: String,
    host: String,
    trusted: Arc<[PublicKey]>,
    sharing: Arc<Sharing>,
    devices: watch::Sender<HashMap<PublicKey, Stay>>,
}

impl Gate {
    pub fn new(owner: String, host: String, trusted: Arc<[PublicKey]>, sharing: Arc<Sharing>) -> Self {
        let mut changes = sharing.changes();
        let gate = Self(Arc::new(Inner { owner, host, trusted, sharing, devices: watch::Sender::default() }));
        let inner = Arc::downgrade(&gate.0);
        tokio::spawn(async move {
            while changes.changed().await.is_ok() {
                let Some(gate) = inner.upgrade().map(Self) else { return };
                let devices: Vec<_> = gate.0.devices.borrow().keys().copied().collect();
                for device in devices.into_iter().filter(|device| !gate.knows(*device)) {
                    gate.turn_out(device, Refusal::NotLetIn);
                }
            }
        });
        gate
    }

    /// The service says which account a device is in. Whether it may come in is for the user's other devices to say.
    fn knows(&self, device: PublicKey) -> bool {
        self.0.sharing.admits(&self.0.owner, &text(device.as_bytes()))
    }

    /// Like `admit`, but another device may have let it in just now.
    pub async fn welcome(&self, device: PublicKey, credential: Option<&str>) -> Result<(), Refusal> {
        match self.admit(device, credential) {
            Err(Refusal::NotLetIn) => {}
            other => return other,
        }
        if let Err(error) = self.0.sharing.sync().await {
            tracing::warn!(%error, "cannot ask whether a device was let in");
        }
        self.admit(device, credential)
    }

    /// Lets a device in, or stay longer.
    fn admit(&self, device: PublicKey, credential: Option<&str>) -> Result<(), Refusal> {
        let Inner { owner, host, trusted, .. } = &*self.0;
        let expected = Expected { trusted, owner, host, client: &text(device.as_bytes()) };
        let until = check(credential, &expected, id::now())?;
        if !self.knows(device) {
            return Err(Refusal::NotLetIn);
        }
        self.set(device, Ok(until));
        let gate = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            loop {
                let left = Duration::from_millis((until - id::now()).max(0) as u64);
                if left.is_zero() {
                    break;
                }
                sleep(left.min(GLANCE)).await;
            }
            let Some(gate) = gate.upgrade().map(Self) else { return };
            // Unless it has a newer credential by now.
            if gate.0.devices.borrow().get(&device) == Some(&Ok(until)) {
                gate.set(device, Err(Refusal::Expired));
            }
        });
        Ok(())
    }

    /// Ends all connections of a device.
    pub fn turn_out(&self, device: PublicKey, refusal: Refusal) {
        self.set(device, Err(refusal));
    }

    fn set(&self, device: PublicKey, stay: Stay) {
        self.0.devices.send_modify(|devices| {
            devices.insert(device, stay);
        });
    }

    /// Whether the device is in, or comes in within a moment.
    pub async fn expect(&self, device: PublicKey) -> bool {
        let mut devices = self.0.devices.subscribe();
        let is_in = devices.wait_for(|devices| matches!(devices.get(&device), Some(Ok(_))));
        timeout(PATIENCE, is_in).await.is_ok_and(|found| found.is_ok())
    }

    /// Returns once a device has to leave.
    pub async fn end(&self, device: PublicKey) -> Refusal {
        let mut devices = self.0.devices.subscribe();
        let mut refusal = Refusal::NoCredential;
        // Fails only if the gate is gone, which holds the other end.
        let _ = devices
            .wait_for(|devices| match devices.get(&device) {
                Some(Err(why)) => {
                    refusal = *why;
                    true
                }
                _ => false,
            })
            .await;
        refusal
    }
}
