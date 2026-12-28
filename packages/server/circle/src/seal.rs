//! The box that holds all secrets of the account.

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit};

use crate::letter::expand;
use crate::{Forged, fields};

const NONCE: usize = 12;

/// Which box it is. A box says so itself, so that nobody can pass off one for another.
#[derive(Debug, Clone, Copy)]
pub struct Edition<'a> {
    pub account: &'a str,
    /// Goes up with every new key.
    pub epoch: u64,
    /// Goes up with every change.
    pub version: u64,
}

/// Opens the boxes of an account. There is a new one whenever a device is removed.
#[derive(Clone, PartialEq, Eq)]
pub struct Key([u8; 32]);

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Key")
    }
}

impl Key {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self(rand::random())
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// For the disk of this device.
    pub fn to_bytes(&self) -> [u8; 32] {
        self.0
    }

    /// Shows the account service that a device has the key, which does not follow from it.
    pub fn pass(&self, account: &str, epoch: u64) -> [u8; 32] {
        let mut pass = [0; 32];
        expand(&self.0, &fields("thinkite pass 1", &[account.as_bytes(), &epoch.to_be_bytes()]), &mut pass);
        pass
    }

    pub fn seal(&self, edition: Edition<'_>, secrets: &[u8]) -> Vec<u8> {
        seal(&self.0, &describe(edition), secrets)
    }

    pub fn open(&self, edition: Edition<'_>, sealed: &[u8]) -> Result<Vec<u8>, Forged> {
        open(&self.0, &describe(edition), sealed)
    }
}

fn describe(Edition { account, epoch, version }: Edition<'_>) -> Vec<u8> {
    fields("thinkite box 1", &[account.as_bytes(), &epoch.to_be_bytes(), &version.to_be_bytes()])
}

/// Encrypts, together with a number that is never used again. What it is about has to be the same when it is opened.
pub fn seal(key: &[u8; 32], about: &[u8], text: &[u8]) -> Vec<u8> {
    let nonce: [u8; NONCE] = rand::random();
    let sealed = Aes256Gcm::new(key.into()).encrypt(&nonce.into(), Payload { msg: text, aad: about });
    [&nonce[..], &sealed.expect("only fails for texts of many gigabytes")].concat()
}

pub fn open(key: &[u8; 32], about: &[u8], sealed: &[u8]) -> Result<Vec<u8>, Forged> {
    let (nonce, sealed) = sealed.split_first_chunk::<NONCE>().ok_or(Forged)?;
    Aes256Gcm::new(key.into()).decrypt(nonce.into(), Payload { msg: sealed, aad: about }).map_err(|_| Forged)
}
