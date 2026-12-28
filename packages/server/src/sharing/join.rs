//! Lets a new device in: it shows a code, and the user types it on one that is in.

use std::sync::Arc;
use std::time::Duration;

use circle::{Correspondent, Forged, Gift, Joining as Who, Key, Newcomer};
use serde_json::json;
use tokio::time::{Instant, sleep};

use super::service::{Asking, Trouble, bytes, key, text};
use super::{Known, Member, Sharing, refused, trouble};
use crate::error::Result;

/// How long a code is good for, and for how many answers that do not fit.
const LIFE: Duration = Duration::from_secs(15 * 60);
const TRIES: u32 = 3;
/// How often to look for an answer.
const PAUSE: Duration = Duration::from_secs(2);
/// How long the new device may take to tell whether the code was right.
const PATIENCE: Duration = Duration::from_secs(30);
/// How many wrong codes one may type for a device in the time that a code lives.
const MISSES: u32 = 5;

pub struct Misses {
    count: u32,
    since: Instant,
}

/// The code that this device shows.
pub struct Joining {
    pub code: String,
    /// Which of our questions to the others it belongs to. None before the device is in an account.
    pub question: Option<u64>,
}

impl Sharing {
    /// Shows a new code. In no account yet, the device asks with it as soon as it is in one.
    pub async fn new_code(self: &Arc<Self>) -> Result<()> {
        let code = Newcomer::code();
        if self.account().is_some() {
            return self.start_joining(code).await;
        }
        self.state.lock().unwrap().joining = Some(Joining { code, question: None });
        Ok(())
    }

    /// Waits until somebody types the code on another device.
    pub async fn start_joining(self: &Arc<Self>, code: String) -> Result<()> {
        // The service keeps only the last question, which has to be the one with the code that we show.
        let _question = self.question.lock().await;
        let newcomer = self.ask(&code).await.map_err(trouble)?;
        let question = {
            let mut state = self.state.lock().unwrap();
            state.questions += 1;
            state.joining = Some(Joining { code: code.clone(), question: Some(state.questions) });
            state.questions
        };
        let sharing = self.clone();
        tokio::spawn(async move {
            match sharing.wait(&code, question, newcomer).await {
                Ok(true) => {}
                Ok(false) => sharing.stop_joining(question),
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
        if state.joining.as_ref().is_some_and(|joining| joining.question == Some(question)) {
            state.joining = None;
        }
    }

    /// Whether no other question took its place.
    fn is_open(&self, question: u64) -> bool {
        self.state.lock().unwrap().joining.as_ref().is_some_and(|joining| joining.question == Some(question))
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
                && self.enter(gift).await?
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
    async fn enter(&self, gift: Gift) -> Result<bool> {
        let Gift { account, key, epoch, version } = gift;
        let _turn = self.turn.lock().await;
        if self.state.lock().unwrap().saved.account.as_ref() != Some(&account) {
            return Ok(false);
        }
        self.update(|state| {
            state.joining = None;
            state.is_left_behind = false;
            if let Some(known) = state.known() {
                let members = std::mem::take(&mut known.members);
                *known = Known { key: Some(text(key.to_bytes())), epoch, version, members, ..Known::default() };
            }
        })?;
        self.catch_up().await?;
        Ok(true)
    }

    /// Hands the key to the device that shows this code.
    pub async fn approve(&self, typed: &str, device: Option<&str>) -> Result<Member> {
        let digits: String = typed.chars().filter(char::is_ascii_digit).collect();
        if digits.len() != 6 {
            return Err(refused("malformed_code", "a code has six digits"));
        }
        self.sync().await?;
        let (account, known) = self.taking_part()?;
        let asking = self.find(device)?;
        self.may_type_for(&asking.public_key)?;

        let key_of_box = key(known.key.as_deref().unwrap_or_default())?;
        let who = (key(&asking.public_key)?, key(&asking.address)?);
        let gift = Gift { account, key: Key::from_bytes(key_of_box), epoch: known.epoch, version: known.version };
        let answer = circle::answer(&digits, Who { device: &who.0, address: &who.1 }, &bytes(&asking.message)?, &gift);
        let answer = answer.map_err(anyhow::Error::from)?;
        self.service.answer(self.device()?, &asking, &answer).await.map_err(trouble)?;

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
                self.misses.lock().unwrap().remove(&asking.public_key);
                return Ok(member);
            }
            // It asks again, so what we answered did not fit.
            let now = self.find(Some(&asking.public_key));
            if now.is_ok_and(|now| now.message != asking.message) {
                break;
            }
        }
        let mut misses = self.misses.lock().unwrap();
        misses.entry(asking.public_key).or_insert(Misses { count: 0, since: Instant::now() }).count += 1;
        Err(refused("wrong_code", "the device did not accept this code. Compare it with the one it shows now"))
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

    /// The code is easy to guess for somebody who may try as often as they like, and each time we answer is a try.
    fn may_type_for(&self, device: &str) -> Result<()> {
        let mut misses = self.misses.lock().unwrap();
        misses.retain(|_, misses| misses.since.elapsed() < LIFE);
        if misses.get(device).is_some_and(|misses| misses.count >= MISSES) {
            return Err(refused("too_many_codes", "too many wrong codes for this device. Try again later"));
        }
        Ok(())
    }
}
