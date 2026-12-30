//! Who works on which session, and when.
//!
//! At most one execution runs for a session. What has to be done is written to the database first and rings the doorbell
//! of the session, so that nothing is forgotten when the server dies in between. Whoever rings need not think of anything
//! else: once it is stored, somebody comes. The doorbell is touched only here. It is taken by the execution that is on
//! duty, or silenced by a stop, in one transaction with whatever goes with it. After every execution somebody looks at it
//! again.

use std::collections::{HashMap, HashSet};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};

use futures_util::FutureExt;
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use super::{Engine, FAREWELL, Interrupted};
use crate::db::Write;
use crate::error::{Error, Result, crash};
use crate::pause;
use crate::session::inbox::{self, Reach};

/// Where an execution begins.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Start {
    /// With the messages that wait.
    Fresh,
    /// In the middle of the work that was cut off.
    Continue,
}

/// The right to work on a session. It ends with a stop, and with it the right to answer the doorbell.
#[derive(Clone)]
pub(super) struct Duty {
    pub start: Start,
    pub stop: CancellationToken,
}

impl Duty {
    /// Takes note of the doorbell. After a stop it rings for somebody else, and while files are rewound nobody hears it.
    pub fn answer(&self, write: &Write, session: &str) -> Result<bool> {
        let query = "UPDATE session_v2 SET doorbell = 0 WHERE id = ?1 AND doorbell = 1 AND revert IS NULL";
        Ok(!self.stop.is_cancelled() && write.prepare_cached(query)?.execute([session])? > 0)
    }
}

/// Says that there is something to do in a session. Once it is stored, somebody looks at it.
pub(super) fn ring(write: &mut Write, session: &str) -> Result<()> {
    write.prepare_cached("UPDATE session_v2 SET doorbell = 1 WHERE id = ?1")?.execute([session])?;
    write.rang(session);
    Ok(())
}

pub(super) fn silence(write: &Write, session: &str) -> Result<()> {
    write.prepare_cached("UPDATE session_v2 SET doorbell = 0 WHERE id = ?1")?.execute([session])?;
    Ok(())
}

pub(super) fn rings(db: &Connection, session: &str) -> Result<bool> {
    let query = "SELECT 1 FROM session_v2 WHERE id = ?1 AND doorbell = 1 AND revert IS NULL";
    Ok(db.prepare_cached(query)?.exists([session])?)
}

/// A session that is being worked on.
struct Active {
    stop: CancellationToken,
    /// It may have rung since somebody last looked.
    again: bool,
    /// The parent of this subagent does not want to hear how it ends.
    silent: bool,
    /// The user wants it to stop, which counts even if the server stops right after.
    called_off: bool,
    /// Nobody works on it; it is only kept from being worked on.
    kept: bool,
    finished: CancellationToken,
}

impl Active {
    fn new(stop: CancellationToken, kept: bool) -> Self {
        Self { stop, again: false, silent: false, called_off: false, kept, finished: CancellationToken::new() }
    }
}

pub(super) struct Turns {
    active: Mutex<HashMap<String, Active>>,
    /// Sessions that will be gone in a moment.
    leaving: Mutex<HashSet<String>>,
    /// Those that rang before the work may begin.
    early: Mutex<Option<HashSet<String>>>,
    runtime: Handle,
}

impl Turns {
    pub fn new() -> Self {
        let early = Mutex::new(Some(HashSet::new()));
        Self { active: Mutex::default(), leaving: Mutex::default(), early, runtime: Handle::current() }
    }

    pub fn is_busy(&self, session: &str) -> bool {
        self.active.lock().unwrap().contains_key(session)
    }

    pub fn is_leaving(&self, session: &str) -> bool {
        self.leaving.lock().unwrap().contains(session)
    }

    /// Whatever comes of the work on this subagent, its parent is not told.
    pub fn hush(&self, session: &str) {
        if let Some(active) = self.active.lock().unwrap().get_mut(session) {
            active.silent = true;
        }
    }

    pub fn is_silent(&self, session: &str) -> bool {
        self.active.lock().unwrap().get(session).is_some_and(|active| active.silent)
    }

    pub fn is_called_off(&self, session: &str) -> bool {
        self.active.lock().unwrap().get(session).is_some_and(|active| active.called_off)
    }

    /// Whether there was anything to stop.
    fn stop(&self, session: &str) -> bool {
        match self.active.lock().unwrap().get_mut(session) {
            Some(active) if !active.kept && !active.stop.is_cancelled() => {
                active.called_off = true;
                active.stop.cancel();
                true
            }
            _ => false,
        }
    }

    /// Returns when nobody works on the session any more.
    async fn rest(&self, session: &str) {
        loop {
            let finished = self.active.lock().unwrap().get(session).map(|active| active.finished.clone());
            match finished {
                Some(finished) => finished.cancelled().await,
                None => return,
            }
        }
    }

    /// Stops the work on these sessions and takes no more for them, until `readmit`.
    pub async fn dismiss(&self, family: &[String]) {
        self.leaving.lock().unwrap().extend(family.iter().cloned());
        for id in family {
            if let Some(active) = self.active.lock().unwrap().get(id) {
                active.stop.cancel();
            }
        }
        for id in family {
            let _ = tokio::time::timeout(FAREWELL, self.rest(id)).await;
        }
    }

    pub fn readmit(&self, family: &[String]) {
        self.leaving.lock().unwrap().retain(|id| !family.contains(id));
    }
}

/// Keeps the agent from working on a session while its files change under it.
pub(super) struct Kept<'a> {
    engine: &'a Arc<Engine>,
    session: &'a str,
}

impl Drop for Kept<'_> {
    fn drop(&mut self) {
        let Some(active) = self.engine.turns.active.lock().unwrap().remove(self.session) else { return };
        active.finished.cancel();
        if active.again {
            self.engine.wake(self.session);
        }
    }
}

impl Engine {
    /// Lets the work begin, with that of the last server first if `go_on` says so.
    pub async fn begin(self: &Arc<Self>, go_on: bool) -> Result<()> {
        if go_on {
            self.resume().await?;
        }
        let early = self.turns.early.lock().unwrap().take();
        early.into_iter().flatten().for_each(|session| self.wake(&session));
        Ok(())
    }

    /// Makes sure that somebody looks whether a session rings.
    pub(super) fn wake(self: &Arc<Self>, session: &str) {
        if let Some(early) = &mut *self.turns.early.lock().unwrap() {
            early.insert(session.to_owned());
            return;
        }
        self.start(session, Start::Fresh);
    }

    pub(super) fn start(self: &Arc<Self>, session: &str, start: Start) {
        let mut active = self.turns.active.lock().unwrap();
        if let Some(active) = active.get_mut(session) {
            active.again = true;
            return;
        }
        if self.shutdown.is_cancelled() || self.turns.is_leaving(session) {
            return;
        }
        let duty = Duty { start, stop: self.shutdown.child_token() };
        active.insert(session.to_owned(), Active::new(duty.stop.clone(), false));
        self.tasks.spawn_on(self.clone().work(session.to_owned(), duty), &self.turns.runtime);
    }

    async fn work(self: Arc<Self>, session: String, mut duty: Duty) {
        loop {
            pause::at("begin", &session).await;
            let done = AssertUnwindSafe(self.execute(&session, &duty)).catch_unwind().await;
            let done = done.unwrap_or_else(|_| Err(crash()));
            if let Err(error) = &done {
                // A deleted session has nothing more to tell.
                if !matches!(error, Error::SessionNotFound(_)) {
                    tracing::error!(session, "{error:?}");
                }
            }
            pause::at("rest", &session).await;
            match self.next(&session, done.is_ok()).await {
                Some(next) => duty = next,
                None => return,
            }
        }
    }

    /// Goes on if the session rings again, and otherwise leaves it. What is broken is not tried again by itself.
    async fn next(&self, session: &str, is_fine: bool) -> Option<Duty> {
        loop {
            let asked = std::mem::take(&mut self.turns.active.lock().unwrap().get_mut(session)?.again);
            let mut rang = false;
            if (is_fine || asked) && !self.shutdown.is_cancelled() {
                let id = session.to_owned();
                rang = self.db.read(move |db| rings(db, &id)).await.unwrap_or_else(|error| {
                    tracing::error!(session, "{error:?}");
                    false
                });
            }
            pause::at("leave", session).await;
            let mut active = self.turns.active.lock().unwrap();
            let entry = active.get_mut(session)?;
            if self.shutdown.is_cancelled() || self.turns.is_leaving(session) || !(rang || entry.again) {
                entry.finished.cancel();
                active.remove(session);
                return None;
            }
            // It rang while we looked, so look again.
            if !rang {
                continue;
            }
            let duty = Duty { start: Start::Fresh, stop: self.shutdown.child_token() };
            let finished = entry.finished.clone();
            *entry = Active { finished, ..Active::new(duty.stop.clone(), false) };
            return Some(duty);
        }
    }

    /// Stops the work on a session. With `resume` it goes on at once with the tasks that wait.
    pub async fn interrupt(self: &Arc<Self>, session: &str, resume: bool) -> Result<Interrupted> {
        let id = self.log(session).await?.session;
        pause::at("stop", session).await;
        let engine = self.clone();
        let stop = move |write: &mut Write| {
            // Plain messages in the queue wait until the user goes on.
            let more = resume && inbox::next(write, &id, Reach::Tasks)?.head().is_some();
            silence(write, &id)?;
            if more {
                ring(write, &id)?;
            }
            // Before anything else can ring, or it would be taken for something that was called off as well.
            Ok(engine.turns.stop(&id))
        };
        let interrupted = self.db.write(stop).await?;
        self.ahead.stop(session);
        if !interrupted && !resume && self.jobs.is_running(session) {
            self.stop_waiting(session).await?;
        }
        Ok(Interrupted { interrupted })
    }

    /// Ends a subagent that is not at work, but is not over either: it waits for what it runs in the background.
    pub(super) async fn stop_waiting(self: &Arc<Self>, session: &str) -> Result<()> {
        self.turns.rest(session).await;
        if self.jobs.cancel(session).is_some() {
            self.drop_jobs_of(session).await?;
            self.wake(session);
        }
        Ok(())
    }

    /// The user has refused what the agent wanted to do, which is as good as a stop. What waits is left alone.
    pub(super) async fn call_off(self: &Arc<Self>, session: &str) -> Result<()> {
        let (engine, id) = (self.clone(), session.to_owned());
        let stop = move |write: &mut Write| {
            silence(write, &id)?;
            engine.turns.stop(&id);
            Ok(())
        };
        self.db.write(stop).await?;
        self.ahead.stop(session);
        Ok(())
    }

    /// Nobody works on the session for as long as this is kept.
    pub(super) fn keep<'a>(self: &'a Arc<Self>, session: &'a str) -> Result<Kept<'a>> {
        let mut active = self.turns.active.lock().unwrap();
        if active.contains_key(session) {
            return Err(Error::Busy(session.to_owned()));
        }
        active.insert(session.to_owned(), Active::new(CancellationToken::new(), true));
        Ok(Kept { engine: self, session })
    }

    /// The sessions that are being worked on.
    pub fn active(&self) -> Value {
        let active = self.turns.active.lock().unwrap();
        let working = active.iter().filter(|(_, active)| !active.kept);
        working.map(|(id, _)| (id.clone(), json!({"type": "running"}))).collect()
    }

    /// Returns when nobody works on the session any more.
    pub async fn wait(&self, session: &str) -> Result<()> {
        self.log(session).await?;
        self.turns.rest(session).await;
        Ok(())
    }
}
