//! The crate `circle` for the phone app: one function that takes a question as JSON and answers with JSON. Bytes are
//! base64url. What the phone does with the answers is in `packages/app/src/lib/sharing.ts`.

use std::ffi::{CStr, CString, c_char};
use std::sync::Mutex;

use anyhow::Context;
use base64::Engine as _;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use circle::{Correspondent, Edition, Forged, Gift, Joining, Key, Newcomer};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The phone, while it waits for an answer to its code. It shows one code at a time.
static NEWCOMER: Mutex<Option<Newcomer>> = Mutex::new(None);

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Question {
    /// A new key for a box.
    Key,
    /// Where a device gets letters. `device` is always its secret key.
    Address {
        device: String,
    },
    /// Shows the account service that we have the key.
    Pass {
        key: String,
        account: String,
        epoch: u64,
    },
    Seal {
        key: String,
        account: String,
        epoch: u64,
        version: u64,
        secrets: String,
    },
    Open {
        key: String,
        account: String,
        epoch: u64,
        version: u64,
        sealed: String,
    },
    /// Hands over the key of a new epoch.
    Write {
        device: String,
        to: String,
        account: String,
        epoch: u64,
        key: String,
    },
    /// Reads such a letter, if `address` belongs to the one that wrote it.
    Read {
        device: String,
        address: String,
        account: String,
        epoch: u64,
        letter: String,
    },
    IsVouched {
        voucher: String,
        by: String,
        account: String,
        since: u64,
        public_key: String,
        address: String,
    },
    /// Asks to be let in, with a new code unless there is one.
    Ask {
        device: String,
        public_key: String,
        code: Option<String>,
    },
    Receive {
        answer: String,
    },
    /// Lets in a device that shows a code.
    Answer {
        device: String,
        code: String,
        public_key: String,
        address: String,
        message: String,
        account: String,
        key: String,
        epoch: u64,
        version: u64,
    },
}

fn text(bytes: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

fn bytes(text: &str) -> anyhow::Result<Vec<u8>> {
    Ok(BASE64_URL_SAFE_NO_PAD.decode(text)?)
}

fn array(text: &str) -> anyhow::Result<[u8; 32]> {
    bytes(text)?.try_into().map_err(|_| anyhow::anyhow!("not a key"))
}

fn open_with(text: &str) -> anyhow::Result<Key> {
    Ok(Key::from_bytes(array(text)?))
}

/// Null for what does not fit, which is no fault of ours.
fn or_null(found: Result<impl Into<Value>, Forged>) -> Value {
    found.map_or(Value::Null, Into::into)
}

fn answer(question: Question) -> anyhow::Result<Value> {
    Ok(match question {
        Question::Key => text(Key::new().to_bytes()).into(),
        Question::Address { device } => text(Correspondent::of(&array(&device)?).address()).into(),
        Question::Pass { key, account, epoch } => pass(&open_with(&key)?, &account, epoch).into(),
        Question::Seal { key, account, epoch, version, secrets } => {
            let key = open_with(&key)?;
            let sealed = key.seal(Edition { account: &account, epoch, version }, secrets.as_bytes());
            json!({"box": text(sealed), "passHash": text(Sha256::digest(pass(&key, &account, epoch)))})
        }
        Question::Open { key, account, epoch, version, sealed } => {
            let opened = open_with(&key)?.open(Edition { account: &account, epoch, version }, &bytes(&sealed)?);
            match opened {
                Ok(secrets) => String::from_utf8(secrets)?.into(),
                Err(Forged) => Value::Null,
            }
        }
        Question::Write { device, to, account, epoch, key } => {
            let writer = Correspondent::of(&array(&device)?);
            text(writer.write(&array(&to)?, &account, epoch, &open_with(&key)?)?).into()
        }
        Question::Read { device, address, account, epoch, letter } => {
            let reader = Correspondent::of(&array(&device)?);
            let key = reader.read(&array(&address)?, &account, epoch, &bytes(&letter)?);
            or_null(key.map(|key| text(key.to_bytes())))
        }
        Question::IsVouched { voucher, by, account, since, public_key, address } => {
            let (device, address) = (array(&public_key)?, array(&address)?);
            let new = Joining { device: &device, address: &address };
            circle::is_vouched(&bytes(&voucher)?, &array(&by)?, &account, since, new).into()
        }
        Question::Ask { device, public_key, code } => {
            let code = code.unwrap_or_else(Newcomer::code);
            let address = Correspondent::of(&array(&device)?).address();
            let me = Joining { device: &array(&public_key)?, address: &address };
            let (newcomer, message) = Newcomer::new(&code, me);
            *NEWCOMER.lock().unwrap() = Some(newcomer);
            json!({"code": code, "message": text(message)})
        }
        Question::Receive { answer } => {
            let newcomer = NEWCOMER.lock().unwrap().take().context("nobody asked")?;
            or_null(newcomer.receive(&bytes(&answer)?).map(|Gift { account, key, epoch, version }| {
                json!({"account": account, "key": text(key.to_bytes()), "epoch": epoch, "version": version})
            }))
        }
        Question::Answer { device, code, public_key, address, message, account, key, epoch, version } => {
            let (public_key, address) = (array(&public_key)?, array(&address)?);
            let new = Joining { device: &public_key, address: &address };
            let voucher = text(circle::vouch(&array(&device)?, &account, epoch, new));
            let gift = Gift { account, key: open_with(&key)?, epoch, version };
            json!({"answer": text(circle::answer(&code, new, &bytes(&message)?, &gift)?), "voucher": voucher})
        }
    })
}

fn pass(key: &Key, account: &str, epoch: u64) -> String {
    text(key.pass(account, epoch))
}

/// `{"ok": …}`, or `{"error": …}` for a question that makes no sense.
pub fn reply(question: &str) -> String {
    let found = serde_json::from_str(question).map_err(Into::into).and_then(answer);
    found.map_or_else(|error| json!({"error": error.to_string()}), |ok| json!({"ok": ok})).to_string()
}

/// # Safety
/// The question is text that ends with a zero. The answer goes back to `circle_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn circle_reply(question: *const c_char) -> *mut c_char {
    let question = unsafe { CStr::from_ptr(question) }.to_string_lossy();
    CString::new(reply(&question)).expect("JSON has no zeros").into_raw()
}

/// # Safety
/// Only for what `circle_reply` gave, and only once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn circle_free(answer: *mut c_char) {
    drop(unsafe { CString::from_raw(answer) });
}
