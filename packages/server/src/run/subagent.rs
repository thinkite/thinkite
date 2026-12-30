//! Sessions that work for another session, and what that one hears of them.

use std::sync::Arc;

use rusqlite::{Connection, params};
use serde_json::{json, to_value};

use super::background::{Note, note};
use super::turns::rings;
use super::{Engine, Log, rewind, ring};
use crate::db::Write;
use crate::error::Result;
use crate::id;
use crate::job::{self, Job, Work};
use crate::session::change::Reason;
use crate::session::inbox::{Delivery, Item};
use crate::session::message::{Problem, User};
use crate::session::{self, Change};

/// How the work on a subagent ended.
struct Report {
    state: &'static str,
    /// What the parent reads.
    body: String,
}

impl Engine {
    /// Gives work to a subagent. One that is busy already hears of it as soon as it can.
    pub async fn assign(self: &Arc<Self>, mut job: Job, message: User) -> Result<()> {
        let log = self.log(&job.id).await?;
        let (engine, child) = (self.clone(), job.id.clone());
        let _turn = self.rewinding.lock(child.clone()).await;
        let assign = move |write: &mut Write| {
            // Like any new message, this one makes a rewind final.
            rewind::commit(write, &log)?;
            let new = !engine.jobs.is_running(&job.id);
            if new {
                job.since = write.last_number(&job.id)?;
                job.save(write)?;
                write.announce(job.updated("running"));
            }
            let item = Item { kind: "user".to_owned(), payload: to_value(message)?, delivery: Delivery::Steer };
            log.record(write, Change::Enqueued { id: id::ascending("msg"), item })?;
            ring(write, &log.session)?;
            if new {
                // Whoever calls it off from here on has to wait for the database, and finds all of it there.
                engine.jobs.add(job, None);
            }
            Ok(())
        };
        self.db.write(assign).await
    }

    /// Reports work that was called off before it began.
    pub(super) async fn give_up(self: &Arc<Self>, log: &Log) -> Result<()> {
        let id = &*log.session;
        // Its job may have been cancelled, or the user has stopped the subagent itself.
        if self.jobs.is_cancelled(id) || self.jobs.is_running(id) && self.turns.is_called_off(id) {
            self.finish(log, Change::Interrupted { reason: Reason::User }, None).await?;
        }
        Ok(())
    }

    /// Writes down that the work on a session is over. If it is a subagent, its parent learns of it in the same breath,
    /// or once the background work of the subagent is over, too. The end of that wakes the subagent, so it comes here again.
    /// `begun` is the number of the event with which the work began. Work that never began has no end either.
    pub(super) async fn finish(self: &Arc<Self>, log: &Log, end: Change, begun: Option<i64>) -> Result<()> {
        let id = log.session.to_string();
        let parent = match end {
            // The next server goes on with it.
            Change::Interrupted { reason: Reason::Shutdown } => None,
            _ => self.sessions.get(&id).await?.parent,
        };
        let Some(parent) = parent else { return log.tell(end).await };
        let (engine, log) = (self.clone(), log.clone());
        let write = move |write: &mut Write| {
            let quiet = engine.turns.is_leaving(&parent) || engine.turns.is_silent(&id);
            let may_wait = matches!(end, Change::Succeeded {}) && !quiet && !engine.jobs.is_cancelled(&id);
            if may_wait && (job::waits(write, &id)? || rings(write, &id)?) {
                if !engine.jobs.is_running(&id) {
                    let job = Job { since: begun.unwrap_or_default(), ..unasked(write, &id, &parent)? };
                    job.save(write)?;
                    write.announce(job.updated("running"));
                    engine.jobs.add(job, None);
                }
                if begun.is_some() {
                    log.record(write, end)?;
                }
                return Ok(None);
            }
            let finished = engine.jobs.finish(&id);
            let job = finished.as_ref().map(|finished| &finished.job);
            let since = job.map(|job| job.since).or(begun).unwrap_or_default();
            let report = outcome(write, &id, &end, since, job.is_some())?;
            if begun.is_some() {
                log.record(write, end)?;
            }
            if let Some(job) = job {
                job.forget(write)?;
            }
            let Some(report) = report.filter(|_| !quiet) else { return Ok(finished) };
            let Some(job) = job else {
                let job = unasked(write, &id, &parent)?;
                note(write, &parent, tell(&job, &report), true)?;
                return Ok(finished);
            };
            // One that was stopped counts as over before its parent hears of it.
            let (updated, stopped) = (job.updated(report.state), report.state == "cancelled");
            if stopped {
                write.announce(updated.clone());
            }
            note(write, &parent, tell(job, &report), true)?;
            if !stopped {
                write.announce(updated);
            }
            Ok(finished)
        };
        // Whoever waits for the end of the job goes on once all of this is stored.
        self.db.write(write).await.map(drop)
    }
}

/// What a parent is told of work it did not ask for, because the user wrote to the subagent directly.
fn unasked(db: &Connection, child: &str, parent: &str) -> Result<Job> {
    let session = session::get(db, child)?;
    let agent = session.agent.map_or_else(|| "subagent".to_owned(), |agent| agent.0);
    Ok(Job::subagent(parent, child, &agent, session.title.as_deref().unwrap_or("Subagent")))
}

/// Nothing if the subagent had nothing to say and nobody waits for it.
fn outcome(db: &Connection, child: &str, end: &Change, since: i64, expected: bool) -> Result<Option<Report>> {
    Ok(match end {
        Change::Failed { error: Problem { message, .. } } => Some(Report { state: "error", body: message.clone() }),
        Change::Interrupted { .. } => Some(Report { state: "cancelled", body: "Subagent cancelled".to_owned() }),
        _ => {
            let said = last_words(db, child, since)?;
            (said.is_some() || expected).then(|| {
                let body = said.filter(|said| !said.is_empty());
                let body = body.unwrap_or_else(|| "Subagent completed without a text response.".to_owned());
                Report { state: "completed", body }
            })
        }
    })
}

/// The text of the last answer of each turn since `since`, if there was one.
fn last_words(db: &Connection, session: &str, since: i64) -> Result<Option<String>> {
    let mut statement = db.prepare_cached(
        "SELECT id FROM (SELECT id, type, data, lead(type) OVER (ORDER BY seq) AS next FROM session_message
                         WHERE session_id = ?1 AND type IN ('assistant', 'idle') AND seq > ?2 ORDER BY seq)
         WHERE type = 'assistant' AND next IS NOT 'assistant' AND data ->> '$.error' IS NULL",
    )?;
    let answers =
        statement.query_map(params![session, since], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    let mut statement = db.prepare_cached(
        "SELECT data ->> '$.text' FROM session_part WHERE message_id = ?1 AND type = 'text' ORDER BY ordinal",
    )?;
    let mut texts: Vec<String> = vec![];
    for answer in &answers {
        texts.extend(statement.query_map([answer], |row| row.get(0))?.collect::<Result<Vec<_>, _>>()?);
    }
    texts.retain(|text| !text.is_empty());
    Ok((!answers.is_empty()).then(|| texts.join("\n\n")))
}

fn tell(job: &Job, report: &Report) -> Note {
    let Report { state, body } = report;
    let (child, title) = (&job.id, job.title());
    let attributes = format!("kind=\"subagent\" sessionID=\"{child}\" state=\"{state}\" description=\"{title}\"");
    let agent = match &job.work {
        Work::Subagent { agent, .. } => agent.as_str(),
        Work::Shell { .. } => "",
    };
    let metadata = json!({"source": "subagent", "childID": child, "agent": agent, "state": state});
    Note {
        id: Some(job.notice.clone()),
        description: Some(title.to_owned()),
        ..Note::new(job::result(&attributes, body), metadata)
    }
}
