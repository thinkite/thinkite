//! Letters between two devices that know each other. Each has a pair of keys, and only the two can work out what they have
//! in common. So a letter that opens is from the other one.

use curve25519_dalek::montgomery::MontgomeryPoint;
use hkdf::Hkdf;
use sha2::Sha256;

use crate::seal::{open, seal};
use crate::{Forged, Joining, Key, fields};

/// The side of a device that writes and reads letters.
#[derive(Clone)]
pub struct Correspondent([u8; 32]);

impl Correspondent {
    /// Its key follows from the one that the device already has, so there is nothing more to keep.
    pub fn of(device: &[u8; 32]) -> Self {
        let mut secret = [0; 32];
        expand(device, b"thinkite letters 1", &mut secret);
        Self(secret)
    }

    pub fn address(&self) -> [u8; 32] {
        MontgomeryPoint::mul_base_clamped(self.0).to_bytes()
    }

    /// What the two have in common. The one who writes comes first, so that a letter cannot be sent back.
    fn common(&self, other: &[u8; 32], from: &[u8; 32], to: &[u8; 32]) -> Result<[u8; 32], Forged> {
        let point = MontgomeryPoint(*other).mul_clamped(self.0);
        // An address that gives the same for everybody.
        if point.to_bytes() == [0; 32] {
            return Err(Forged);
        }
        let mut key = [0; 32];
        expand(point.as_bytes(), &fields("thinkite letter 1", &[from, to]), &mut key);
        Ok(key)
    }

    /// Hands over the key of a new epoch.
    pub fn write(&self, to: &[u8; 32], account: &str, epoch: u64, key: &Key) -> Result<Vec<u8>, Forged> {
        let common = self.common(to, &self.address(), to)?;
        Ok(seal(&common, &about(account, epoch), &key.to_bytes()))
    }

    pub fn read(&self, from: &[u8; 32], account: &str, epoch: u64, letter: &[u8]) -> Result<Key, Forged> {
        let common = self.common(from, from, &self.address())?;
        let key = open(&common, &about(account, epoch), letter)?;
        Ok(Key::from_bytes(key.try_into().map_err(|_| Forged)?))
    }
}

/// What a device signs about one that it lets in, for those that do not know the new one yet and get a letter from it. It
/// holds for devices that know no later epoch: when a device is removed there is a new one, and nobody vouches for it there.
pub fn voucher(account: &str, epoch: u64, new: Joining<'_>) -> Vec<u8> {
    fields("thinkite voucher 1", &[account.as_bytes(), &epoch.to_be_bytes(), new.device, new.address])
}

fn about(account: &str, epoch: u64) -> Vec<u8> {
    fields("thinkite new key 1", &[account.as_bytes(), &epoch.to_be_bytes()])
}

pub fn expand(from: &[u8], what_for: &[u8], into: &mut [u8]) {
    Hkdf::<Sha256>::new(None, from).expand(what_for, into).expect("not too long");
}
