//! IDs that sort by the time they were made: `<kind>_`, 12 hex digits of time and counter, 14 random characters.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const RANDOM: usize = 14;
const ALPHABET: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Milliseconds since 1970, the unit of every time the server stores or sends.
pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// An ID that sorts after all earlier ones.
pub fn ascending(kind: &str) -> String {
    build(kind, stamp())
}

/// An ID that sorts before all earlier ones, so the newest comes first.
pub fn descending(kind: &str) -> String {
    build(kind, !stamp())
}

/// The time with a 12-bit counter behind it. IDs made within one millisecond still differ and stay in order.
fn stamp() -> u64 {
    static LAST: Mutex<u64> = Mutex::new(0);
    let mut last = LAST.lock().unwrap_or_else(|broken| broken.into_inner());
    *last = ((now() as u64) << 12).max(*last) + 1;
    *last
}

fn build(kind: &str, stamp: u64) -> String {
    let random: String = (0..RANDOM).map(|_| ALPHABET[rand::random_range(0..ALPHABET.len())] as char).collect();
    format!("{kind}_{:012x}{random}", stamp & 0xffff_ffff_ffff)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_sort_by_time() {
        let up: Vec<_> = (0..10_000).map(|_| ascending("evt")).collect();
        assert!(up.is_sorted() && up.iter().all(|id| id.len() == "evt_".len() + 26));
        let down: Vec<_> = (0..10_000).map(|_| descending("ses")).collect();
        assert!(down.iter().rev().is_sorted());
    }
}
