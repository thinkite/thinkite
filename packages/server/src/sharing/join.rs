//! Lets a new device in: it shows a code, and the user types it on one that is in.

use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use circle::{Correspondent, Forged, Gift, Joining as Who, Newcomer};
use iroh::{PublicKey, Signature};
use serde_json::json;
use tokio::time::{Instant, sleep};

use super::service::{Asking, Letter, Trouble, bytes, key, text};
use super::{Known, Member, Sharing, refused, signed_out, trouble};
use crate::error::Result;

/// How long a code is good for, and for how many answers that do not fit.
const LIFE: Duration = Duration::from_secs(15 * 60);
const TRIES: u32 = 3;
/// How often to look for an answer.
const PAUSE: Duration = Duration::from_secs(2);
/// How long the new device may take to tell whether the code was right.
const PATIENCE: Duration = Duration::from_secs(30);
/// The code that this device shows.
pub struct Joining {
    pub code: String,
    /// Which of our questions to the others it belongs to.
    pub question: u64,
}

/// The address of a device that we do not know, if one that we know let it in since we heard from the others last.
pub fn vouched(letter: &Letter, account: &str, known: &Known) -> Option<[u8; 32]> {
    let by = letter.vouched_by.as_deref().filter(|by| known.members.iter().any(|member| member.public_key == *by))?;
    let (epoch, signature) = letter.voucher.as_deref()?.split_once('.')?;
    // Of an older epoch it may be about a device that was removed.
    let epoch = epoch.parse().ok().filter(|epoch| *epoch >= known.epoch)?;
    let (device, address) = (key(&letter.from).ok()?, key(letter.address.as_deref()?).ok()?);
    let signed = circle::voucher(account, epoch, Who { device: &device, address: &address });
    let signature = Signature::from_bytes(&bytes(signature).ok()?.try_into().ok()?);
    PublicKey::from_bytes(&key(by).ok()?).ok()?.verify(&signed, &signature).ok()?;
    Some(address)
}

impl Sharing {
    /// Finds out whether another device has to let this one in, and shows a code if so: a new one, unless the user has seen
    /// one already.
    pub async fn join(self: &Arc<Self>, code: Option<String>) -> Result<()> {
        self.sync().await?;
        self.account().ok_or_else(signed_out)?;
        if self.keys().is_some() {
            return Ok(());
        }
        let code = code.unwrap_or_else(Newcomer::code);
        // The service keeps only the last question, which has to be the one with the code that we show.
        let _question = self.question.lock().await;
        let newcomer = self.ask(&code).await.map_err(trouble)?;
        let question = {
            let mut state = self.state.lock().unwrap();
            state.questions += 1;
            state.joining = Some(Joining { code: code.clone(), question: state.questions });
            state.questions
        };
        let sharing = self.clone();
        tokio::spawn(async move {
            match sharing.wait(&code, question, newcomer).await {
                Ok(_) => sharing.stop_joining(question),
                Err(error) => {
                    tracing::warn!(%error, "this computer was not let in");
                    // Perhaps another device took it out. Then it is signed out, and the code did not just run out.
                    let _ = sharing.sync().await;
                    sharing.stop_joining(question);
                }
            }
        });
        Ok(())
    }

    fn stop_joining(&self, question: u64) {
        let mut state = self.state.lock().unwrap();
        if state.joining.as_ref().is_some_and(|joining| joining.question == question) {
            state.joining = None;
        }
    }

    /// Whether no other question took its place.
    fn is_open(&self, question: u64) -> bool {
        self.state.lock().unwrap().joining.as_ref().is_some_and(|joining| joining.question == question)
    }

    async fn ask(&self, code: &str) -> Result<Newcomer, Trouble> {
        let Ok((device, me)) = self.device().and_then(|device| Ok((device, self.myself()?))) else {
            return Err(Trouble::Unknown);
        };
        let address = Correspondent::of(&device.to_bytes()).address();
        let (newcomer, message) = Newcomer::new(code, Who { device: device.public().as_bytes(), address: &address });
        let ask = json!({"address": me.address, "name": me.name, "kind": me.kind, "message": text(message)});
        self.service.ask(device, ask).await?;
        Ok(newcomer)
    }

    /// Whether somebody let us in. Each answer that does not fit used up a try, whoever it was from.
    async fn wait(self: &Arc<Self>, code: &str, question: u64, mut newcomer: Newcomer) -> Result<bool> {
        let device = self.device()?;
        let until = Instant::now() + LIFE;
        for left in (0..TRIES).rev() {
            let answer = loop {
                sleep(PAUSE).await;
                if Instant::now() > until || !self.is_open(question) {
                    return Ok(false);
                }
                match self.service.hear(device).await {
                    Ok(Some(answer)) => break answer,
                    Ok(None) | Err(Trouble::Unreachable | Trouble::Other(_)) => {}
                    Err(other) => return Err(trouble(other)),
                }
            };
            if let Ok(gift) = bytes(&answer).map_err(|_| Forged).and_then(|answer| newcomer.receive(&answer))
                && self.enter(gift, question).await?
            {
                return Ok(true);
            }
            if left == 0 {
                break;
            }
            let _question = self.question.lock().await;
            if !self.is_open(question) {
                return Ok(false);
            }
            newcomer = self.ask(code).await.map_err(trouble)?;
        }
        tracing::warn!("too many answers did not fit the code");
        Ok(false)
    }

    /// Takes the key, if it is for the account that we are in.
    async fn enter(&self, gift: Gift, question: u64) -> Result<bool> {
        let Gift { account, key, epoch, version } = gift;
        let _turn = self.turn.lock().await;
        // Meanwhile the user may have started over.
        if self.account().as_ref() != Some(&account) || !self.is_open(question) {
            return Ok(false);
        }
        self.keep(&account, &Known { key: Some(text(key.to_bytes())), epoch, version, ..Known::default() })?;
        self.catch_up().await?;
        // Not if the others changed the key just now.
        Ok(self.keys().is_some())
    }

    /// Hands the key to the device that shows this code.
    pub async fn approve(&self, typed: &str, device: Option<&str>) -> Result<Member> {
        let digits: String = typed.chars().filter(char::is_ascii_digit).collect();
        if digits.len() != 6 {
            return Err(refused("malformed_code", "a code has six digits"));
        }
        self.sync().await?;
        self.taking_part()?;
        let asking = self.find(device)?;
        if self.has(&asking.public_key) {
            // It was in, but lost the key. That it is back in the box is how we see that the code was right.
            self.edit(|secrets| secrets.leave(&asking.public_key)).await?;
        }

        let (account, known) = self.taking_part()?;
        let (pass, epoch) = (known.pass(&account)?, known.epoch);
        let who = (key(&asking.public_key)?, key(&asking.address)?);
        let who = Who { device: &who.0, address: &who.1 };
        let voucher = self.device()?.sign(&circle::voucher(&account, epoch, who)).to_bytes();
        let voucher = format!("{epoch}.{}", text(voucher));
        let key = known.key()?.context("there is no key")?;
        let gift = Gift { account, key, epoch, version: known.version };
        let answer = circle::answer(&digits, who, &bytes(&asking.message)?, &gift).map_err(anyhow::Error::from)?;
        self.service.answer(self.device()?, &pass, &asking, &answer, &voucher).await.map_err(trouble)?;

        let until = Instant::now() + PATIENCE;
        while Instant::now() < until {
            sleep(PAUSE).await;
            self.sync().await?;
            let member = {
                let state = self.state.lock().unwrap();
                let members = state.secrets.iter().flat_map(|secrets| &secrets.members);
                members.clone().find(|member| member.public_key == asking.public_key).cloned()
            };
            if let Some(member) = member {
                return Ok(member);
            }
            // It asks again, so what we answered did not fit.
            let now = self.find(Some(&asking.public_key));
            if now.is_ok_and(|now| now.message != asking.message) {
                break;
            }
        }
        Err(refused("wrong_code", "the device did not accept this code. Compare it with the one it shows now"))
    }

    fn has(&self, device: &str) -> bool {
        self.state.lock().unwrap().secrets.as_ref().is_some_and(|secrets| secrets.has(device))
    }

    fn find(&self, device: Option<&str>) -> Result<Asking> {
        let state = self.state.lock().unwrap();
        let mut fitting = state.waiting.iter().filter(|one| device.is_none_or(|device| one.public_key == device));
        match (fitting.next(), fitting.next()) {
            (Some(only), None) => Ok(only.clone()),
            (None, _) => Err(refused("not_asking", "no device asks to be let in")),
            _ => Err(refused("several_ask", "several devices ask to be let in. Say which one")),
        }
    }
}

#[cfg(test)]
mod tests {
    use iroh::SecretKey;

    use super::*;

    #[test]
    fn a_device_is_known_by_what_one_we_know_signed() {
        let [old, new, stranger] = [1, 2, 3].map(|seed| SecretKey::from_bytes(&[seed; 32]));
        let public = |device: &SecretKey| text(device.public().as_bytes());
        let member = Member { public_key: public(&old), ..Member::default() };
        let known = Known { epoch: 5, members: vec![member], ..Known::default() };
        let address = [7; 32];
        let letter = |by: &SecretKey, claimed: &SecretKey, account: &str, epoch: u64| {
            let signed = circle::voucher(account, epoch, Who { device: new.public().as_bytes(), address: &address });
            Letter {
                from: public(&new),
                text: String::new(),
                address: Some(text(address)),
                vouched_by: Some(public(claimed)),
                voucher: Some(format!("{epoch}.{}", text(by.sign(&signed).to_bytes()))),
            }
        };
        let is_vouched = |letter: &Letter| vouched(letter, "ada", &known) == Some(address);
        assert!(is_vouched(&letter(&old, &old, "ada", 5)));
        assert!(is_vouched(&letter(&old, &old, "ada", 6)));
        // It may have been removed since.
        assert!(!is_vouched(&letter(&old, &old, "ada", 4)));
        assert!(!is_vouched(&letter(&stranger, &stranger, "ada", 5)));
        assert!(!is_vouched(&letter(&stranger, &old, "ada", 5)));
        assert!(!is_vouched(&letter(&old, &old, "bob", 5)));
        let good = || letter(&old, &old, "ada", 5);
        assert!(!is_vouched(&Letter { address: Some(text([8; 32])), ..good() }));
        assert!(!is_vouched(&Letter { from: public(&stranger), ..good() }));
        assert!(!is_vouched(&Letter {
            voucher: good().voucher.map(|voucher| voucher.replacen('5', "6", 1)),
            ..good()
        }));
        assert!(!is_vouched(&Letter { voucher: None, ..good() }));
    }
}
