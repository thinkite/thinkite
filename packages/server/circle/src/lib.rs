//! How the devices of an account share secrets that the account service cannot read. The service only passes things on, and
//! may do anything with them: drop them, change them, make up its own, or bring back old ones.
//!
//! All secrets are in one box (`seal`). Its key is made on the first device, and is only ever on devices.
//!
//! A new device gets the key from an old one (`join`): it shows a code of six digits, and the user types it there. SPAKE2
//! makes a strong key out of the code. Whoever is in between can try one code for each message that a device answers, and
//! cannot try the others later.
//!
//! When a device is removed, the others get a new key, which is passed on in letters (`write`).

mod join;
mod letter;
mod seal;
mod voucher;

pub use join::{Gift, Joining, Newcomer, answer};
pub use letter::Correspondent;
pub use seal::{Edition, Key};
pub use voucher::{is_vouched, vouch};

/// Why something that arrived does not count. The reason is not told apart: a wrong code looks like a changed message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("this was not made with the right key, or was changed on the way")]
pub struct Forged;

/// Fields one after another, each after its length, so that no two lists look the same.
fn fields(of: &str, fields: &[&[u8]]) -> Vec<u8> {
    let mut all = Vec::new();
    for field in [of.as_bytes()].iter().chain(fields) {
        all.extend((field.len() as u64).to_be_bytes());
        all.extend_from_slice(field);
    }
    all
}
