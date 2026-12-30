//! What the agent and the user let run beside the conversation, and how the session hears about it.

use std::sync::Arc;

use rusqlite::Connection;
use serde_json::{Value, json};

use super::send::known;
use super::{Engine, Log, ring};
use crate::db::Write;
use crate::error::{Error, Result};
use crate::id;
use crate::job::{self, Job, Work};
use crate::project::Location;
use crate::session::Change;
use crate::session::change::record;
use crate::session::inbox::{self, Delivery, Item, Waiting};
use crate::session::message;
use crate::shell::ending::{Ending, report};
use crate::shell::{self, Info, Running, Status};

const LEFT_BEHIND: &str = "The server restarted while this command was running, so its result is unknown. It was probably \
                           stopped, but it may also have finished or still be running. Check before you run it again.";

/// How much of the output of a user's command stays in the conversation.
const MAX_OUTPUT: u64 = 1024 * 1024;

/// A note for the model that the user did not write.
#[derive(Debug)]
pub struct Note {
    pub id: Option<String>,
    pub text: String,
    pub description: Option<String>,
    pub metadata: Option<Value>,
    pub delivery: Delivery,
}

impl Note {
    pub fn new(text: String, metadata: Value) -> Self {
        Self { id: None, text, description: None, metadata: Some(metadata), delivery: Delivery::Steer }
    }

    pub(super) fn item(self) -> (String, Item) {
        let mut payload = json!({"text": self.text});
        if let Some(description) = self.description {
            payload["description"] = description.into();
        }
        if let Some(metadata) = self.metadata {
            payload["metadata"] = metadata;
        }
        let id = self.id.unwrap_or_else(|| id::ascending("msg"));
        (id, Item { kind: "synthetic".to_owned(), payload, delivery: self.delivery })
    }
}

fn exists(db: &Connection, session: &str) -> Result<bool> {
    Ok(db.prepare_cached("SELECT 1 FROM session_v2 WHERE id = ?1")?.exists([session])?)
}

/// Puts a note into the inbox of `session`, if there still is one. With `wake` the agent has to look at it.
pub(super) fn note(write: &mut Write, session: &str, note: Note, wake: bool) -> Result<bool> {
    if !exists(write, session)? {
        return Ok(false);
    }
    let (id, item) = note.item();
    record(write, session, None, Change::Enqueued { id, item })?;
    if wake {
        ring(write, session)?;
    }
    Ok(true)
}

/// Which jobs a client wants to see.
#[derive(Debug, Default)]
pub struct Wanted {
    pub session: Option<String>,
    pub kind: Option<String>,
    pub status: Option<String>,
    pub descendants: bool,
}

impl Engine {
    /// Lets a command go on without anybody waiting for it. The session is told when it is over.
    pub async fn detach(
        self: &Arc<Self>,
        job: Job,
        shell: Running,
        location: Location,
        told_at: Option<Location>,
    ) -> Result<()> {
        self.jobs.add(job.clone(), Some(shell.clone()));
        let saved = job.clone();
        let save = self.db.write(move |write| {
            saved.save(write)?;
            let event = saved.updated("running");
            write.announce(match told_at {
                Some(location) => event.at(location),
                None => event,
            });
            Ok(())
        });
        save.await?;
        let engine = self.clone();
        tokio::spawn(async move {
            if let Err(error) = engine.watch(job, shell, location).await {
                tracing::error!("cannot tell how a command ended: {error:?}");
            }
        });
        Ok(())
    }

    async fn watch(self: &Arc<Self>, job: Job, shell: Running, location: Location) -> Result<()> {
        let info = shell.finished().await;
        // The next server will tell it.
        if self.shutdown.is_cancelled() {
            return Ok(());
        }
        let ending = Ending::read(&info, shell.exceeded()).await;
        let Some(finished) = self.jobs.finish(&job.id) else { return Ok(()) };
        let (job, cancelled) = (finished.job.clone(), finished.cancelled);
        let (state, (text, metadata)) = match cancelled {
            true => ("cancelled", report(&info, Some(&job.id), "cancelled", "Cancelled", None)),
            false => ("completed", report(&info, Some(&job.id), "completed", &ending.full_text(), Some(&ending))),
        };
        let tell = move |write: &mut Write| {
            let message = Note {
                id: Some(job.notice.clone()),
                description: Some(job.title().to_owned()),
                ..Note::new(text, metadata)
            };
            note(write, &job.session, message, true)?;
            job.forget(write)?;
            let event = job.updated(state);
            write.announce(if cancelled { event } else { event.at(location) });
            Ok(())
        };
        self.db.write(tell).await
    }

    /// The user does not want to wait for the commands of a session any longer.
    pub async fn move_to_background(self: &Arc<Self>, session: &str) -> Result<()> {
        let log = self.log(session).await?;
        let awaited = self.jobs.take_all(session);
        if awaited.is_empty() {
            return Ok(());
        }
        let list: Vec<_> = awaited.iter().map(|awaited| format!("- shell: {}", awaited.job.title())).collect();
        for awaited in awaited {
            self.detach(awaited.job, awaited.shell, log.location.clone(), None).await?;
            awaited.moved.cancel();
        }
        let text = format!(
            "User requested that active blocking work be moved to the background.\n\nBackgrounded work:\n{}\n\nThe \
             backgrounded work is still unfinished. Move on to other work if you can. If there is nothing else useful \
             to do, finish your response. Do not wait, sleep, poll, or report the backgrounded work as complete until \
             a later completion notification is added to the conversation.",
            list.join("\n")
        );
        let message = Note { metadata: None, ..Note::new(text, Value::Null) };
        let id = log.session.to_string();
        self.db.write(move |write| note(write, &id, message, true)).await?;
        Ok(())
    }

    /// The jobs that are not over yet.
    pub async fn jobs(&self, wanted: Wanted) -> Result<Vec<Value>> {
        let family = match wanted.session {
            Some(id) => {
                self.sessions.get(&id).await?;
                Some(if wanted.descendants { self.sessions.family(&id).await? } else { vec![id] })
            }
            None => None,
        };
        let fits = |job: &Job| {
            family.as_ref().is_none_or(|family| family.contains(&job.session))
                && wanted.kind.as_ref().is_none_or(|kind| kind == job.kind())
                && wanted.status.as_ref().is_none_or(|status| status == "running")
        };
        Ok(self.jobs.list().iter().filter(|job| fits(job)).map(|job| job.shown("running", None)).collect())
    }

    /// Ends a job. With `quiet` the session is not told, because whoever asked for it will say so.
    pub async fn cancel_job(self: &Arc<Self>, id: &str, quiet: bool) -> Result<()> {
        if quiet {
            return self.drop_job(id).await;
        }
        let Some((job, over)) = self.jobs.cancel(id) else { return Ok(()) };
        if let Work::Subagent { child, .. } = &job.work {
            self.interrupt(child, false).await?;
            // It may have begun to wait in the same moment.
            self.stop_waiting(child).await?;
        }
        over.cancelled().await;
        Ok(())
    }

    /// Ends a job without a word to the session that started it.
    pub(super) async fn drop_job(self: &Arc<Self>, id: &str) -> Result<()> {
        let Some(job) = self.jobs.drop(id) else { return Ok(()) };
        if let Work::Subagent { child, .. } = &job.work {
            self.turns.hush(child);
            // One that is being deleted was stopped already, and hears of nothing any more.
            if !self.turns.is_leaving(child) {
                self.interrupt(child, false).await?;
            }
            if !self.turns.is_busy(child) {
                self.drop_jobs_of(child).await?;
            }
        }
        let engine = self.clone();
        let write = move |write: &mut Write| {
            job.forget(write)?;
            // A subagent that waited for it has to look again, unless it is to end as well.
            if engine.jobs.is_running(&job.session) && !engine.jobs.is_cancelled(&job.session) {
                ring(write, &job.session)?;
            }
            Ok(())
        };
        self.db.write(write).await
    }

    /// Ends what a session runs in the background, without a word to it.
    pub(super) async fn drop_jobs_of(self: &Arc<Self>, session: &str) -> Result<()> {
        for job in self.jobs.list().into_iter().filter(|job| job.session == session) {
            Box::pin(self.drop_job(&job.id)).await?;
        }
        Ok(())
    }

    /// Runs a command of the user in the conversation, and returns when it is over. The model learns about it with the
    /// next message.
    pub async fn run_command(self: &Arc<Self>, session: &str, id: Option<String>, command: String) -> Result<()> {
        let log = self.log(session).await?;
        let project = self.projects.resolve(&log.location.directory).await?;
        let entries = self.config.entries(&log.location.directory).await?;
        let start = shell::Start {
            command: command.clone(),
            cwd: log.location.directory.clone().into(),
            shell: super::shell_of(&entries),
            room: crate::tool::output::Room::of(&entries),
            folder: self.paths.data.join("shell").join(&project.id),
            location: log.location.clone(),
            metadata: serde_json::Map::from_iter([
                ("sessionID".to_owned(), session.into()),
                ("background".to_owned(), true.into()),
            ]),
            base: self.environment(session),
            env: vec![],
            limit: None,
        };
        let shell = match self.shells.start(start) {
            Ok(shell) => shell,
            Err(error) => {
                let text = format!("User shell command failed to start:\n{command}\n\n{error}");
                let metadata = json!({"source": "shell", "state": "error"});
                let message = Note { description: Some(command), ..Note::new(text, metadata) };
                self.add_note(&log, message, false).await?;
                return Err(Error::Unavailable { message: error.to_string(), service: "shell" });
            }
        };
        // It is written down even if the client does not wait for the end.
        let engine = self.clone();
        let work = tokio::spawn(async move { engine.follow_command(&log, id, shell).await });
        work.await.map_err(anyhow::Error::from)?
    }

    async fn follow_command(&self, log: &Log, id: Option<String>, shell: Running) -> Result<()> {
        let info = serde_json::to_value(shell.info())?;
        log.tell(Change::ShellStarted { shell: info, message: id }).await?;
        let info = shell.finished().await;
        let output = shell::piece(&info.file, 0, MAX_OUTPUT).await?;
        let (text, metadata) = users_report(&info).await;
        let ended = Change::ShellEnded { shell: serde_json::to_value(&info)?, output: serde_json::to_value(output)? };
        let (id, item) = Note::new(text, metadata).item();
        log.tell_all(vec![ended, Change::Enqueued { id, item }]).await
    }

    /// Puts a note into the conversation. Sending the same ID twice does nothing the second time. While messages are
    /// taken back it only waits: just the user decides what becomes of those.
    pub async fn add_note(self: &Arc<Self>, log: &Log, note: Note, wake: bool) -> Result<Waiting> {
        let (id, item) = note.item();
        let log = log.clone();
        let add = move |write: &mut Write| {
            if let Some(known) = known(write, &log.session, &id, "synthetic", "Synthetic input")? {
                return Ok(known);
            }
            record(write, &log.session, None, Change::Enqueued { id: id.clone(), item })?;
            if wake {
                ring(write, &log.session)?;
            }
            inbox::find(write, &id)?.ok_or_else(|| anyhow::anyhow!("the note is gone").into())
        };
        self.db.write(add).await
    }

    /// The variables of a session, if a client has set its own.
    pub fn environment(&self, session: &str) -> Option<Vec<(String, String)>> {
        self.environments.lock().unwrap().get(session).cloned()
    }

    /// Commands of this session see exactly these variables from now on, until the server stops.
    pub async fn set_environment(&self, session: &str, variables: Vec<(String, String)>) -> Result<()> {
        self.log(session).await?;
        self.environments.lock().unwrap().insert(session.to_owned(), variables);
        Ok(())
    }

    /// Tells a session about a command that the last server left behind. If that one crashed, the command may have gone on.
    pub(super) async fn tell_of_command(&self, job: &Job, shell: &str, command: &str) -> Result<()> {
        let id = &job.id;
        let attributes = format!("kind=\"shell\" id=\"{id}\" state=\"unknown\" command=\"{command}\"");
        let text = job::result(&attributes, LEFT_BEHIND);
        let metadata = json!({"source": "shell", "shellID": shell, "jobID": id, "state": "unknown"});
        let message =
            Note { id: Some(job.notice.clone()), description: Some(command.to_owned()), ..Note::new(text, metadata) };
        let job = job.clone();
        let write = move |write: &mut Write| {
            // The last server may have told it already.
            let known = inbox::find(write, &job.notice)?.is_some() || message::delivered(write, &job.notice)?.is_some();
            if !known {
                note(write, &job.session, message, false)?;
            }
            job.forget(write)
        };
        self.db.write(write).await
    }
}

async fn users_report(info: &Info) -> (String, Value) {
    let ending = Ending::read(info, None).await;
    let killed = info.status == Status::Killed;
    let text = match killed {
        true => format!("{}\n\nCancelled", ending.text()),
        false => ending.full_text(),
    };
    let state = if killed { "cancelled" } else { "completed" };
    let (text, metadata) = report(info, None, state, &text, Some(&ending));
    (format!("The following shell command was executed by the user:\n{text}"), metadata)
}
