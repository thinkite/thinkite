//! Sessions that work for another session, and what that one hears of them.

use std::sync::Arc;

use rusqlite::{Connection, params};
use serde_json::{json, to_value};

use super::background::{Note, note};
use super::{Engine, Log, rewind, ring};
use crate::db::Write;
use crate::error::Result;
use crate::id;
use crate::job::{Job, Work};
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
    pub async fn assign(self: &Arc<Self>, job: Job, message: User) -> Result<()> {
        let log = self.log(&job.id).await?;
        let (engine, child) = (self.clone(), job.id.clone());
        let _turn = self.rewinding.lock(child.clone()).await;
        let assign = move |write: &mut Write| {
            // Like any new message, this one makes a rewind final.
            rewind::commit(write, &log)?;
            let new = !engine.jobs.is_running(&job.id);
            if new {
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

    /// Writes down that the work on a session is over. If it is a subagent, its parent learns of it in the same breath.
    /// `begun` is the number of the event with which the work began. Work that never began has no end either.
    pub(super) async fn finish(self: &Arc<Self>, log: &Log, end: Change, begun: Option<i64>) -> Result<()> {
        let id = log.session.to_string();
        let parent = match end {
            // The next server goes on with it.
            Change::Interrupted { reason: Reason::Shutdown } => None,
            _ => self.sessions.get(&id).await?.parent,
        };
        let Some(parent) = parent else { return log.tell(end).await };
        let still_running = self.still_running(&id).await?;
        let finished = self.jobs.finish(&id);
        let job = finished.as_ref().map(|finished| finished.job.clone());
        let quiet = self.turns.is_leaving(&parent) || self.turns.is_silent(&id);
        let (log, told) = (log.clone(), parent.clone());
        let write = move |write: &mut Write| {
            let report = outcome(write, &log.session, &end, begun.unwrap_or_default(), job.is_some())?;
            if begun.is_some() {
                log.record(write, end)?;
            }
            if let Some(job) = &job {
                job.forget(write)?;
            }
            let Some(report) = report.filter(|_| !quiet) else { return Ok(false) };
            let Some(job) = job else {
                let job = unasked(write, &log.session, &told)?;
                return note(write, &told, tell(&job, report, &still_running), true);
            };
            // One that was stopped counts as over before its parent hears of it.
            let (updated, stopped) = (job.updated(report.state), report.state == "cancelled");
            if stopped {
                write.announce(updated.clone());
            }
            let added = note(write, &told, tell(&job, report, &still_running), true)?;
            if !stopped {
                write.announce(updated);
            }
            Ok(added)
        };
        self.db.write(write).await?;
        Ok(())
    }

    /// What a subagent left running, one line for each.
    async fn still_running(&self, child: &str) -> Result<Vec<String>> {
        let family = self.sessions.family(child).await?;
        let place = |session: &str| if session == child { String::new() } else { format!(", in {session}") };
        let one_line = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut known = vec![];
        let mut lines = vec![];
        for job in self.jobs.list().into_iter().filter(|job| family.contains(&job.session)) {
            lines.push(match &job.work {
                Work::Shell { shell, command } => {
                    format!("- shell ({shell}{}): {}", place(&job.session), one_line(command))
                }
                Work::Subagent { child, agent, description } => {
                    format!("- subagent ({agent}, sessionID: {child}): {}", one_line(description))
                }
            });
            known.push(job.id);
        }
        // Somebody may also have written to one of them directly.
        for id in family.iter().filter(|id| *id != child && !known.contains(id)) {
            if self.turns.is_busy(id) {
                let session = self.sessions.get(id).await?;
                let agent = session.agent.map_or_else(|| "subagent".to_owned(), |agent| agent.0);
                let title = session.title.unwrap_or_else(|| "Subagent".to_owned());
                lines.push(format!("- subagent ({agent}, sessionID: {id}): {}", one_line(&title)));
            }
        }
        Ok(lines)
    }
}

/// What a parent is told of work it did not ask for, because the user wrote to the subagent directly.
fn unasked(db: &Connection, child: &str, parent: &str) -> Result<Job> {
    let session = session::get(db, child)?;
    let agent = session.agent.map_or_else(|| "subagent".to_owned(), |agent| agent.0);
    Ok(Job::subagent(parent, child, &agent, session.title.as_deref().unwrap_or("Subagent")))
}

/// Nothing if the subagent had nothing to say and nobody waits for it.
fn outcome(db: &Connection, child: &str, end: &Change, begun: i64, expected: bool) -> Result<Option<Report>> {
    Ok(match end {
        Change::Failed { error: Problem { message, .. } } => Some(Report { state: "error", body: message.clone() }),
        Change::Interrupted { .. } => Some(Report { state: "cancelled", body: "Subagent cancelled".to_owned() }),
        _ => {
            let said = last_words(db, child, begun)?;
            (said.is_some() || expected).then(|| {
                let body = said.filter(|said| !said.is_empty());
                let body = body.unwrap_or_else(|| "Subagent completed without a text response.".to_owned());
                Report { state: "completed", body }
            })
        }
    })
}

/// The text of the last answer since `begun`, if there was one.
fn last_words(db: &Connection, session: &str, begun: i64) -> Result<Option<String>> {
    let last: Option<String> = db
        .prepare_cached(
            "SELECT id FROM session_message WHERE session_id = ?1 AND type = 'assistant' AND seq > ?2
             ORDER BY seq DESC LIMIT 1",
        )?
        .query_map(params![session, begun], |row| row.get(0))?
        .next()
        .transpose()?;
    let Some(last) = last else { return Ok(None) };
    let mut statement = db.prepare_cached(
        "SELECT data ->> '$.text' FROM session_part WHERE message_id = ?1 AND type = 'text' ORDER BY ordinal",
    )?;
    let texts = statement.query_map([last], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    Ok(Some(texts.into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n")))
}

fn tell(job: &Job, report: Report, still_running: &[String]) -> Note {
    let Report { state, mut body } = report;
    let (child, title) = (&job.id, job.title());
    let mut shown = state;
    if state == "completed" && !still_running.is_empty() {
        shown = "running";
    }
    if !still_running.is_empty() {
        body = format!("{body}\n\nBackground work still running:\n{}", still_running.join("\n"));
    }
    let attributes = format!("kind=\"subagent\" sessionID=\"{child}\" state=\"{shown}\" description=\"{title}\"");
    let agent = match &job.work {
        Work::Subagent { agent, .. } => agent.as_str(),
        Work::Shell { .. } => "",
    };
    let metadata = json!({"source": "subagent", "childID": child, "agent": agent, "state": state});
    Note {
        id: Some(job.notice.clone()),
        description: Some(title.to_owned()),
        ..Note::new(crate::job::result(&attributes, &body), metadata)
    }
}
