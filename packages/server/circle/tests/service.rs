//! What an account service could try that wants to read the secrets.

use circle::{Correspondent, Edition, Forged, Gift, Joining, Key, Newcomer, answer};

const ADA: Edition<'static> = Edition { account: "ada", epoch: 1, version: 7 };

fn joining<'a>(device: &'a [u8; 32], address: &'a [u8; 32]) -> Joining<'a> {
    Joining { device, address }
}

fn gift() -> Gift {
    Gift { account: "ada".to_owned(), key: Key::new(), epoch: 3, version: 9 }
}

#[test]
fn the_right_code_hands_over_the_key() {
    let (gift, who) = (gift(), joining(&[1; 32], &[2; 32]));
    let (new, message) = Newcomer::new("482913", who);
    let answer = answer("482913", who, &message, &gift).unwrap();
    assert_eq!(new.receive(&answer), Ok(gift));
}

#[test]
fn a_wrong_code_hands_over_nothing() {
    let who = joining(&[1; 32], &[2; 32]);
    let (new, message) = Newcomer::new("482913", who);
    let answer = answer("482914", who, &message, &gift()).unwrap();
    assert_eq!(new.receive(&answer), Err(Forged));
}

#[test]
fn a_device_cannot_be_swapped_for_another() {
    let asked = joining(&[1; 32], &[2; 32]);
    for shown in [joining(&[9; 32], &[2; 32]), joining(&[1; 32], &[9; 32])] {
        let (new, message) = Newcomer::new("482913", asked);
        let answer = answer("482913", shown, &message, &gift()).unwrap();
        assert_eq!(new.receive(&answer), Err(Forged), "{shown:?}");
    }
}

#[test]
fn an_answer_that_was_changed_or_cut_does_not_count() {
    let who = joining(&[1; 32], &[2; 32]);
    let ask = || {
        let (new, message) = Newcomer::new("482913", who);
        (new, answer("482913", who, &message, &gift()).unwrap())
    };
    let length = ask().1.len();
    for at in 0..length {
        let (new, mut answer) = ask();
        answer[at] ^= 1;
        assert_eq!(new.receive(&answer), Err(Forged), "byte {at}");
        let (new, answer) = ask();
        assert_eq!(new.receive(&answer[..at]), Err(Forged), "{at} bytes");
    }
    // One that was meant for an earlier message.
    let (_, old) = ask();
    let (new, _) = ask();
    assert_eq!(new.receive(&old), Err(Forged));
    // Our own message sent back.
    let (new, message) = Newcomer::new("482913", who);
    assert_eq!(new.receive(&message), Err(Forged));
    assert_eq!(answer("482913", who, b"nonsense", &gift()), Err(Forged));
}

#[test]
fn codes_have_six_digits() {
    for _ in 0..1000 {
        let code = Newcomer::code();
        assert!(code.len() == 6 && code.bytes().all(|digit| digit.is_ascii_digit()), "{code}");
    }
}

#[test]
fn a_box_opens_only_as_what_it_is() {
    let key = Key::new();
    let sealed = key.seal(ADA, b"secrets");
    assert_eq!(key.open(ADA, &sealed).unwrap(), b"secrets");
    assert!(!sealed.windows(7).any(|part| part == b"secrets"));
    for other in [Edition { account: "bob", ..ADA }, Edition { epoch: 2, ..ADA }, Edition { version: 8, ..ADA }] {
        assert_eq!(key.open(other, &sealed), Err(Forged), "{other:?}");
    }
    assert_eq!(Key::new().open(ADA, &sealed), Err(Forged));
    for at in 0..sealed.len() {
        let mut changed = sealed.clone();
        changed[at] ^= 1;
        assert_eq!(key.open(ADA, &changed), Err(Forged), "byte {at}");
    }
    assert_eq!(key.open(ADA, &sealed[..5]), Err(Forged));
    assert_ne!(key.seal(ADA, b"secrets"), sealed);
}

#[test]
fn only_the_other_one_reads_a_letter_and_knows_who_wrote_it() {
    let [mac, phone, stranger] = [[1; 32], [2; 32], [3; 32]].map(|device| Correspondent::of(&device));
    let key = Key::new();
    let letter = mac.write(&phone.address(), "ada", 2, &key).unwrap();
    assert_eq!(phone.read(&mac.address(), "ada", 2, &letter).unwrap(), key);
    assert_eq!(stranger.read(&mac.address(), "ada", 2, &letter), Err(Forged));
    assert_eq!(phone.read(&mac.address(), "ada", 3, &letter), Err(Forged));
    assert_eq!(phone.read(&mac.address(), "bob", 2, &letter), Err(Forged));
    // Sent back to the one who wrote it.
    assert_eq!(mac.read(&phone.address(), "ada", 2, &letter), Err(Forged));
    // Somebody who only says that they are the Mac.
    let forged = stranger.write(&phone.address(), "ada", 2, &key).unwrap();
    assert_eq!(phone.read(&mac.address(), "ada", 2, &forged), Err(Forged));
    // An address with which everybody would get the same key.
    assert_eq!(mac.write(&[0; 32], "ada", 2, &key), Err(Forged));
}
