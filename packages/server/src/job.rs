//! Work that goes on beside a conversation: commands in the background and subagents. The session that started it is
//! told once it is over. Until then it has a row in the database, so that it is not forgotten when the server dies.

use std::sync::Mutex;

use indexmap::IndexMap;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::error::Result;
use crate::event::Event;
use crate::id;
use crate::shell::{Info, Running};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Work {
    Shell {
        #[serde(rename = "shellID")]
        shell: String,
        command: String,
        /// Somebody will use it after the agent is done, so nobody waits for its end.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        persistent: bool,
    },
    Subagent {
        #[serde(rename = "childSessionID")]
        child: String,
        agent: String,
        description: String,
    },
}

#[derive(Debug, Clone)]
pub struct Job {
    /// That of the command, or of the session of the subagent.
    pub id: String,
    /// The session that is told how it ended.
    pub session: String,
    /// The ID of the message that will tell it.
    pub notice: String,
    pub started: i64,
    /// The number of the last event of a subagent before it got the work. Its report has all that it said since.
    pub since: i64,
    pub work: Work,
}

/// How a job looks to clients.
#[serde_with::skip_serializing_none]
#[derive(Serialize)]
struct Shown<'a> {
    id: &'a str,
    #[serde(rename = "sessionID")]
    session: &'a str,
    status: &'a str,
    title: &'a str,
    time: Value,
    #[serde(flatten)]
    work: &'a Work,
}

impl Job {
    pub fn command(session: &str, info: &Info, persistent: bool) -> Self {
        let work = Work::Shell { shell: info.id.clone(), command: info.command.clone(), persistent };
        Self::new(info.id.clone(), session, info.time.started, work)
    }

    pub fn subagent(session: &str, child: &str, agent: &str, description: &str) -> Self {
        let work =
            Work::Subagent { child: child.to_owned(), agent: agent.to_owned(), description: description.to_owned() };
        Self::new(child.to_owned(), session, id::now(), work)
    }

    fn new(id: String, session: &str, started: i64, work: Work) -> Self {
        Self { id, session: session.to_owned(), notice: id::ascending("msg"), started, since: 0, work }
    }

    pub fn kind(&self) -> &'static str {
        match self.work {
            Work::Shell { .. } => "shell",
            Work::Subagent { .. } => "subagent",
        }
    }

    pub fn title(&self) -> &str {
        match &self.work {
            Work::Shell { command, .. } => command,
            Work::Subagent { description, .. } => description,
        }
    }

    pub fn shown(&self, status: &str, completed: Option<i64>) -> Value {
        let time = match completed {
            Some(completed) => json!({"started": self.started, "completed": completed}),
            None => json!({"started": self.started}),
        };
        let (id, session, title) = (&*self.id, &*self.session, self.title());
        serde_json::to_value(Shown { id, session, status, title, time, work: &self.work }).unwrap_or_default()
    }

    /// Tells clients what became of it.
    pub fn updated(&self, status: &str) -> Event {
        let completed = (status != "running").then(id::now);
        Event::new("experimental.job.updated", json!({"info": self.shown(status, completed)}))
    }

    pub fn save(&self, db: &Connection) -> Result<()> {
        let child = match &self.work {
            Work::Subagent { child, .. } => Some(child),
            Work::Shell { .. } => None,
        };
        let mut recovery = serde_json::to_value(&self.work)?;
        recovery[if child.is_some() { "parentSessionID" } else { "sessionID" }] = self.session.as_str().into();
        if child.is_some() {
            recovery["afterSeq"] = self.since.into();
        }
        db.execute(
            "INSERT INTO job (notification_id, id, session_id, child_session_id, kind, title, status, recovery,
                              time_created, time_updated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', ?7, ?8, ?8)",
            params![self.notice, self.id, self.session, child, self.kind(), self.title(), recovery, self.started],
        )?;
        Ok(())
    }

    pub fn forget(&self, db: &Connection) -> Result<()> {
        db.execute("DELETE FROM job WHERE notification_id = ?1", [&self.notice])?;
        Ok(())
    }
}

/// What the last server had not finished, oldest first.
pub fn left_behind(db: &Connection) -> Result<Vec<Job>> {
    let mut statement = db.prepare(
        "SELECT id, session_id, notification_id, time_created, recovery FROM job ORDER BY time_created, notification_id",
    )?;
    let mut rows = statement.query([])?;
    let mut found = vec![];
    while let Some(row) = rows.next()? {
        let (id, session, notice, started) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        let recovery: Value = row.get(4)?;
        let since = recovery["afterSeq"].as_i64().unwrap_or_default();
        match serde_json::from_value(recovery) {
            Ok(work) => found.push(Job { id, session, notice, started, since, work }),
            Err(error) => tracing::warn!(%error, "nobody knows what the job {id} was"),
        }
    }
    Ok(found)
}

/// Whether a session has started something that is not over yet. What will be used after it is done does not count.
pub fn waits(db: &Connection, session: &str) -> Result<bool> {
    let query = "SELECT 1 FROM job WHERE session_id = ?1 AND recovery ->> '$.persistent' IS NOT 1";
    Ok(db.prepare_cached(query)?.exists([session])?)
}

/// The way results of background work are written for the model.
pub fn result(attributes: &str, body: &str) -> String {
    format!("<background-result {attributes}>\n{body}\n</background-result>")
}

struct Entry {
    job: Job,
    /// The command, if it is one.
    shell: Option<Running>,
    /// Somebody wants it to end.
    cancelled: bool,
    over: CancellationToken,
}

/// A command that a tool is waiting for.
pub struct Awaited {
    pub job: Job,
    pub shell: Running,
    /// Tells the tool not to wait any longer.
    pub moved: CancellationToken,
}

/// A job that is over. Whoever waits for its end goes on when this is dropped, which is when everybody was told.
pub struct Finished {
    pub job: Job,
    /// Whether somebody wanted it to end.
    pub cancelled: bool,
    _over: DropGuard,
}

#[derive(Default)]
pub struct Jobs {
    running: Mutex<IndexMap<String, Entry>>,
    awaited: Mutex<IndexMap<String, Awaited>>,
}

impl Jobs {
    pub fn add(&self, job: Job, shell: Option<Running>) {
        let entry = Entry { job: job.clone(), shell, cancelled: false, over: CancellationToken::new() };
        self.running.lock().unwrap().insert(job.id, entry);
    }

    pub fn is_running(&self, id: &str) -> bool {
        self.running.lock().unwrap().contains_key(id)
    }

    /// Whether somebody wants it to end.
    pub fn is_cancelled(&self, id: &str) -> bool {
        self.running.lock().unwrap().get(id).is_some_and(|entry| entry.cancelled)
    }

    /// Takes a job out because it is over.
    pub fn finish(&self, id: &str) -> Option<Finished> {
        let entry = self.running.lock().unwrap().shift_remove(id)?;
        Some(Finished { job: entry.job, cancelled: entry.cancelled, _over: entry.over.drop_guard() })
    }

    /// Asks a job to end. Returns it, and what is cancelled once the job is over.
    pub fn cancel(&self, id: &str) -> Option<(Job, CancellationToken)> {
        let mut running = self.running.lock().unwrap();
        let entry = running.get_mut(id)?;
        entry.cancelled = true;
        if let Some(shell) = &entry.shell {
            shell.stop();
        }
        Some((entry.job.clone(), entry.over.clone()))
    }

    /// Ends a job without a word to anybody.
    pub fn drop(&self, id: &str) -> Option<Job> {
        let entry = self.running.lock().unwrap().shift_remove(id)?;
        if let Some(shell) = &entry.shell {
            shell.stop();
        }
        entry.over.cancel();
        Some(entry.job)
    }

    pub fn list(&self) -> Vec<Job> {
        self.running.lock().unwrap().values().map(|entry| entry.job.clone()).collect()
    }

    pub fn wait_for(&self, job: Job, shell: Running) -> CancellationToken {
        let moved = CancellationToken::new();
        let awaited = Awaited { job: job.clone(), shell, moved: moved.clone() };
        self.awaited.lock().unwrap().insert(job.id, awaited);
        moved
    }

    /// Whoever takes it decides what becomes of it. The others come too late.
    pub fn take(&self, id: &str) -> Option<Awaited> {
        self.awaited.lock().unwrap().shift_remove(id)
    }

    pub fn take_all(&self, session: &str) -> Vec<Awaited> {
        let mut awaited = self.awaited.lock().unwrap();
        let ids: Vec<_> = awaited.values().filter(|a| a.job.session == session).map(|a| a.job.id.clone()).collect();
        ids.iter().filter_map(|id| awaited.shift_remove(id)).collect()
    }
}
