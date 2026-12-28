//! How a new device gets the key from an old one, with a code that the user reads on the one and types on the other.

use rand::RngExt as _;
use spake2::{Ed25519Group, Identity, Password, Spake2};

use crate::letter::expand;
use crate::seal::{open, seal};
use crate::{Forged, Key, fields};

/// SPAKE2 sends a letter for the side and a point.
const MESSAGE: usize = 33;

/// Who joins. If the two devices do not mean the same, the code does not fit, so nobody can put in a device of theirs.
#[derive(Debug, Clone, Copy)]
pub struct Joining<'a> {
    /// By which computers know the new device.
    pub device: &'a [u8; 32],
    /// Where it gets letters.
    pub address: &'a [u8; 32],
}

impl Joining<'_> {
    fn sides(&self) -> (Identity, Identity) {
        let side = |name| Identity::new(&fields(name, &[self.device, self.address]));
        (side("thinkite join 1: new"), side("thinkite join 1: old"))
    }
}

fn password(code: &str) -> Password {
    Password::new(code.as_bytes())
}

fn strong(shared: &[u8]) -> [u8; 32] {
    let mut key = [0; 32];
    expand(shared, b"thinkite join 1", &mut key);
    key
}

/// What the new device gets. It may not know the account before, and does not have to believe the service about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gift {
    pub account: String,
    pub key: Key,
    pub epoch: u64,
    /// The box has to be at least as new as this.
    pub version: u64,
}

/// The new device, while it waits for an answer.
pub struct Newcomer(Spake2<Ed25519Group>);

impl Newcomer {
    /// Six digits, for the user to read.
    pub fn code() -> String {
        format!("{:06}", rand::rng().random_range(0..1_000_000))
    }

    /// Also returns the message for the old devices.
    pub fn new(code: &str, joining: Joining<'_>) -> (Self, Vec<u8>) {
        let (new, old) = joining.sides();
        let (state, message) = Spake2::start_a(&password(code), &new, &old);
        (Self(state), message)
    }

    /// Uses it up: whoever made the answer had one try at the code.
    pub fn receive(self, answer: &[u8]) -> Result<Gift, Forged> {
        let (message, sealed) = answer.split_at_checked(MESSAGE).ok_or(Forged)?;
        let shared = self.0.finish(message).map_err(|_| Forged)?;
        let gift = open(&strong(&shared), b"thinkite join 1: key", sealed)?;
        let (key, rest) = gift.split_first_chunk::<32>().ok_or(Forged)?;
        let (epoch, rest) = rest.split_first_chunk::<8>().ok_or(Forged)?;
        let (version, account) = rest.split_first_chunk::<8>().ok_or(Forged)?;
        let account = String::from_utf8(account.to_vec()).map_err(|_| Forged)?;
        let [epoch, version] = [epoch, version].map(|number| u64::from_be_bytes(*number));
        Ok(Gift { account, key: Key::from_bytes(*key), epoch, version })
    }
}

/// What the old device answers once the user typed the code there.
pub fn answer(code: &str, joining: Joining<'_>, message: &[u8], gift: &Gift) -> Result<Vec<u8>, Forged> {
    let (new, old) = joining.sides();
    let (state, mut answer) = Spake2::<Ed25519Group>::start_b(&password(code), &new, &old);
    let shared = state.finish(message).map_err(|_| Forged)?;
    let numbers = [gift.epoch, gift.version].map(u64::to_be_bytes);
    let gift = [&gift.key.to_bytes()[..], numbers.as_flattened(), gift.account.as_bytes()].concat();
    answer.extend(seal(&strong(&shared), b"thinkite join 1: key", &gift));
    Ok(answer)
}
