//! What a device signs about one that it lets in, for those that do not know the new one yet and get a letter from it.
//!
//! It is about an epoch, and holds for devices that know no later one: when a device is removed there is a new epoch, and
//! nobody vouches for it there.

use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};

use crate::{Joining, fields};

fn about(account: &str, epoch: u64, new: Joining<'_>) -> Vec<u8> {
    fields("thinkite voucher 1", &[account.as_bytes(), &epoch.to_be_bytes(), new.device, new.address])
}

/// `device` is the secret key of the one that signs.
pub fn vouch(device: &[u8; 32], account: &str, epoch: u64, new: Joining<'_>) -> Vec<u8> {
    let signature = SigningKey::from_bytes(device).sign(&about(account, epoch, new));
    [&epoch.to_be_bytes()[..], &signature.to_bytes()].concat()
}

/// Whether the device `by` let the new one in, and may have done so after `since`, the last epoch that we know of.
pub fn is_vouched(voucher: &[u8], by: &[u8; 32], account: &str, since: u64, new: Joining<'_>) -> bool {
    let Some((epoch, signature)) = voucher.split_first_chunk::<8>() else { return false };
    let epoch = u64::from_be_bytes(*epoch);
    let (Ok(by), Ok(signature)) = (VerifyingKey::from_bytes(by), Signature::from_slice(signature)) else {
        return false;
    };
    epoch >= since && by.verify_strict(&about(account, epoch, new), &signature).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_is_known_by_what_one_we_know_signed() {
        let [old, stranger] = [[1; 32], [3; 32]];
        let known = SigningKey::from_bytes(&old).verifying_key().to_bytes();
        let new = Joining { device: &[2; 32], address: &[7; 32] };
        let is_good = |voucher: &[u8], new| is_vouched(voucher, &known, "ada", 5, new);
        assert!(is_good(&vouch(&old, "ada", 5, new), new));
        assert!(is_good(&vouch(&old, "ada", 6, new), new));
        // It may have been removed since.
        assert!(!is_good(&vouch(&old, "ada", 4, new), new));
        assert!(!is_good(&vouch(&stranger, "ada", 5, new), new));
        assert!(!is_good(&vouch(&old, "bob", 5, new), new));

        let good = vouch(&old, "ada", 5, new);
        assert!(!is_good(&good, Joining { address: &[8; 32], ..new }));
        assert!(!is_good(&good, Joining { device: &[8; 32], ..new }));
        let mut later = good.clone();
        later[7] = 6;
        assert!(!is_good(&later, new));
        assert!(!is_good(&good[..good.len() - 1], new));
        assert!(!is_good(&[], new));
    }
}
