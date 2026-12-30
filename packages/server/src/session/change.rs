//! Every change of a session is an event. This is the only place that writes sessions to the database.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json, to_value};
use serde_with::skip_serializing_none;

use super::inbox::{self, Delivery, Item};
use super::instruction::{self, Entry, Hashes, State};
use super::message::{Content, Native, Problem, Subagent};
use super::{AgentId, Boundary, Metadata, Model, Revert, Rules, Tokens, fork, get, live, transcript};
use crate::db::Write;
use crate::error::Result;
use crate::event::Event;
use crate::project::Location;
use crate::script::book::head;

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "data")]
pub enum Change {
    #[serde(rename = "session.created")]
    Created(Box<Created>),
    #[serde(rename = "session.renamed")]
    Renamed { title: String },
    #[serde(rename = "session.metadata.updated")]
    Metadata { metadata: Metadata },
    #[serde(rename = "session.permissions")]
    Permissions { permissions: Rules },
    #[serde(rename = "session.archived")]
    Archived {},
    #[serde(rename = "session.unarchived")]
    Unarchived {},
    #[serde(rename = "session.agent.selected")]
    Agent { agent: AgentId, previous: Option<AgentId> },
    #[serde(rename = "session.model.selected")]
    Model { model: Model, previous: Option<Model> },
    #[serde(rename = "session.viewed")]
    Viewed { idle: i64 },
    #[serde(rename = "session.deleted")]
    Deleted {},
    /// A new session begins with the conversation of another one.
    #[serde(rename = "session.forked")]
    Forked {
        #[serde(rename = "parentID")]
        parent: String,
        boundary: Boundary,
        /// The newest version of each instruction.
        instructions: Option<Hashes>,
        #[serde(rename = "instructionEntries")]
        entries: Vec<Entry>,
    },
    #[serde(rename = "session.moved")]
    Moved(Place),

    /// Files are back to how they were before a message. The messages since then are still there.
    #[serde(rename = "session.revert.staged")]
    Staged { revert: Revert },
    #[serde(rename = "session.revert.cleared")]
    Cleared {},
    /// The message `to` and everything after it is gone for good.
    #[serde(rename = "session.revert.committed")]
    Committed { to: String },

    #[serde(rename = "session.inbox.enqueued")]
    Enqueued {
        #[serde(rename = "inboxID")]
        id: String,
        item: Item,
    },
    #[serde(rename = "session.inbox.delivered")]
    Delivered {
        #[serde(rename = "inboxID")]
        id: String,
    },
    #[serde(rename = "session.inbox.cancelled")]
    Cancelled {
        #[serde(rename = "inboxID")]
        id: String,
    },
    #[serde(rename = "session.inbox.delivery.changed")]
    DeliveryChanged {
        #[serde(rename = "inboxID")]
        id: String,
        delivery: Delivery,
    },

    /// The agent sets to work. Until one of the three ends below, the session counts as claimed.
    #[serde(rename = "session.execution.started")]
    Started {},
    #[serde(rename = "session.execution.succeeded")]
    Succeeded {},
    #[serde(rename = "session.execution.failed")]
    Failed { error: Problem },
    #[serde(rename = "session.execution.interrupted")]
    Interrupted { reason: Reason },

    #[serde(rename = "session.instructions.updated")]
    Instructions {
        /// The new version of each instruction that changed.
        delta: Map<String, Value>,
        /// What the model is told about it. Nothing the first time, because then it is all in the system prompt.
        text: Option<String>,
        #[serde(skip)]
        initial: bool,
    },
    #[serde(rename = "session.synthetic")]
    Synthetic { text: String, description: Option<String>, metadata: Option<Value> },

    #[serde(rename = "session.step.started")]
    StepStarted {
        #[serde(rename = "assistantMessageID")]
        message: String,
        agent: String,
        model: Model,
        #[serde(rename = "credentialID")]
        account: Option<String>,
        snapshot: Option<String>,
        started: i64,
    },
    #[serde(rename = "session.step.first-token")]
    FirstToken {
        #[serde(rename = "assistantMessageID")]
        message: String,
    },
    #[serde(rename = "session.step.streamed")]
    Streamed {
        #[serde(rename = "assistantMessageID")]
        message: String,
    },
    #[serde(rename = "session.step.ended")]
    StepEnded(Box<StepEnd>),
    #[serde(rename = "session.step.failed")]
    StepFailed(Box<StepEnd>),
    #[serde(rename = "session.retry.scheduled")]
    RetryScheduled {
        #[serde(rename = "assistantMessageID")]
        message: String,
        attempt: u32,
        at: i64,
        error: Problem,
    },

    #[serde(rename = "session.text.started")]
    TextStarted {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
    },
    #[serde(rename = "session.text.delta")]
    TextDelta {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
        delta: String,
    },
    #[serde(rename = "session.text.ended")]
    TextEnded {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
        text: String,
        native: Option<Native>,
    },
    #[serde(rename = "session.reasoning.started")]
    ReasoningStarted {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
        native: Option<Native>,
    },
    #[serde(rename = "session.reasoning.delta")]
    ReasoningDelta {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
        delta: String,
    },
    #[serde(rename = "session.reasoning.ended")]
    ReasoningEnded {
        #[serde(rename = "assistantMessageID")]
        message: String,
        ordinal: u32,
        text: String,
        native: Option<Native>,
    },

    #[serde(rename = "session.tool.input.started")]
    ToolInputStarted {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        name: String,
    },
    #[serde(rename = "session.tool.input.ended")]
    ToolInputEnded {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        text: String,
    },
    #[serde(rename = "session.tool.called")]
    ToolCalled {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        input: Value,
        executed: bool,
        native: Option<Native>,
    },
    #[serde(rename = "session.tool.progress")]
    ToolProgress {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        metadata: Native,
    },
    #[serde(rename = "session.tool.success")]
    ToolSucceeded {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        content: Vec<Content>,
        metadata: Option<Native>,
        executed: bool,
        native: Option<Native>,
    },
    #[serde(rename = "session.tool.failed")]
    ToolFailed {
        #[serde(rename = "assistantMessageID")]
        message: String,
        id: String,
        error: Problem,
        content: Option<Vec<Content>>,
        metadata: Option<Native>,
        executed: bool,
        native: Option<Native>,
    },

    /// The user runs a command of their own. `message` is the ID it gets in the conversation.
    #[serde(rename = "session.shell.started")]
    ShellStarted {
        shell: Value,
        #[serde(skip)]
        message: Option<String>,
    },
    #[serde(rename = "session.shell.ended")]
    ShellEnded { shell: Value, output: Value },

    /// The model writes a summary. `input` is the ID of the request of the user, if it was one.
    #[serde(rename = "session.compaction.started")]
    CompactionStarted {
        reason: Trigger,
        #[serde(rename = "inputID")]
        input: Option<String>,
    },
    #[serde(rename = "session.compaction.delta")]
    CompactionDelta { text: String },
    #[serde(rename = "session.compaction.ended")]
    CompactionEnded {
        reason: Trigger,
        model: Model,
        #[serde(rename = "credentialID")]
        account: Option<String>,
        text: String,
        cost: Option<f64>,
        tokens: Option<Tokens>,
        /// The first message that is kept word for word beside the summary.
        #[serde(skip)]
        keep: Option<String>,
    },
    #[serde(rename = "session.compaction.failed")]
    CompactionFailed {
        reason: Trigger,
        #[serde(rename = "inputID")]
        input: Option<String>,
        error: Problem,
        cost: Option<f64>,
        tokens: Option<Tokens>,
    },

    /// A request beside the conversation, such as the one for the title.
    #[serde(rename = "session.usage.recorded")]
    UsageRecorded { source: &'static str, cost: f64, tokens: Tokens },
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Created {
    pub slug: String,
    pub version: &'static str,
    #[serde(rename = "projectID")]
    pub project: String,
    #[serde(rename = "parentID")]
    pub parent: Option<String>,
    pub location: Location,
    pub subpath: String,
    pub title: Option<String>,
    pub agent: Option<AgentId>,
    pub metadata: Option<Metadata>,
    pub permissions: Option<Rules>,
    pub model: Option<Model>,
}

/// Where a session works.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Place {
    pub location: Location,
    #[serde(rename = "projectID")]
    pub project: String,
    pub subpath: String,
}

/// Why the conversation is summarised.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Trigger {
    Auto,
    Manual,
}

/// How one request to the model ended.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize)]
pub struct StepEnd {
    #[serde(rename = "assistantMessageID")]
    pub message: String,
    pub error: Option<Problem>,
    pub finish: Option<String>,
    #[serde(rename = "rawFinish")]
    pub raw_finish: Option<String>,
    pub native: Option<Native>,
    pub cost: Option<f64>,
    pub tokens: Option<Tokens>,
    pub snapshot: Option<String>,
    pub files: Option<Vec<String>>,
}

/// Who cut the work short.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    User,
    /// The server stops. The session keeps its claim, so that the next start continues the work.
    Shutdown,
}

impl Trigger {
    fn name(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual => "manual",
        }
    }
}

impl Change {
    /// The version of a stored event. What is only passed on while it happens has none.
    fn version(&self) -> Option<u32> {
        match self {
            Self::TextDelta { .. }
            | Self::ReasoningDelta { .. }
            | Self::ToolProgress { .. }
            | Self::CompactionDelta { .. } => None,
            Self::Deleted {}
            | Self::Forked { .. }
            | Self::Instructions { .. }
            | Self::ToolSucceeded { .. }
            | Self::ToolFailed { .. } => Some(2),
            _ => Some(1),
        }
    }

    /// Whether the event names the folder of the session. What concerns only the work as a whole does not.
    pub fn is_placed(&self) -> bool {
        !matches!(
            self,
            Self::Started {}
                | Self::Succeeded {}
                | Self::Failed { .. }
                | Self::Interrupted { .. }
                | Self::Cancelled { .. }
                | Self::DeliveryChanged { .. }
                | Self::Forked { .. }
        )
    }

    fn event(&self, session: &str) -> Result<Event> {
        let mut body = to_value(self)?;
        let mut data = Map::from_iter([("sessionID".to_owned(), Value::from(session))]);
        if let Value::Object(fields) = body["data"].take() {
            data.extend(fields);
        }
        let metadata = match self {
            Self::Instructions { initial: true, .. } => Some(json!({"instructions": {"initial": true}})),
            Self::CompactionEnded { keep: Some(keep), .. } => Some(json!({"keepID": keep})),
            _ => None,
        };
        let event = Event::new(body["type"].as_str().unwrap_or_default(), data.into());
        let id = match self {
            Self::ShellStarted { message: Some(message), .. } => message.replacen("msg", "evt", 1),
            _ => event.id,
        };
        Ok(Event { id, metadata, ..event })
    }
}

/// Announces `change` and stores what follows from it.
pub fn record(write: &mut Write, id: &str, location: Option<Location>, change: Change) -> Result<()> {
    let event = Event { location, ..change.event(id)? };
    live::follow(write, &change)?;
    let Some(version) = change.version() else {
        write.announce(event);
        return Ok(());
    };
    let (event_id, now) = (event.id.clone(), event.created);
    let seq = match change {
        // Clients see the new sum instead.
        Change::UsageRecorded { .. } => write.number(id)?,
        _ => write.record(id, version, event)?,
    };
    let line = transcript::Line { session: id, id: event_id.replacen("evt", "msg", 1), seq, now };

    match change {
        Change::Created(new) => {
            write.execute(
                "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, path, title, version, metadata,
                                         permission, agent, model, time_created, time_updated)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
                params![
                    id,
                    new.project,
                    new.parent,
                    new.slug,
                    new.location.directory,
                    new.subpath,
                    new.title,
                    new.version,
                    column(&new.metadata)?,
                    column(&new.permissions)?,
                    new.agent.map(|agent| agent.0),
                    column(&new.model)?,
                    now,
                ],
            )?;
        }
        Change::Renamed { title } => set(write, id, "title", title, now)?,
        Change::Metadata { metadata } => set(write, id, "metadata", to_value(metadata)?, now)?,
        Change::Permissions { permissions } => set(write, id, "permission", to_value(permissions)?, now)?,
        Change::Archived {} => set(write, id, "time_archived", now, now)?,
        Change::Unarchived {} => set(write, id, "time_archived", None::<i64>, now)?,
        Change::Agent { agent, previous } => {
            set(write, id, "agent", &agent.0, now)?;
            line.add(write, "agent-switched", json!({"agent": agent, "previous": previous}))?;
        }
        Change::Model { model, previous } => {
            set(write, id, "model", to_value(&model)?, now)?;
            line.add(write, "model-switched", json!({"model": model, "previous": previous}))?;
        }
        Change::Viewed { idle } => {
            write.execute("UPDATE session_v2 SET time_viewed = ?2 WHERE id = ?1", params![id, idle])?;
        }
        Change::Deleted {} => {
            write.execute("DELETE FROM session_v2 WHERE id = ?1", [id])?;
            write.execute("DELETE FROM event_sequence WHERE aggregate_id = ?1", [id])?;
        }

        Change::Forked { parent, boundary, instructions, entries } => {
            fork::apply(write, &line, &parent, &boundary, instructions, &entries)?;
        }
        Change::Moved(place) => {
            let old = get(write, id)?;
            line.add(
                write,
                "location-switched",
                json!({
                    "projectID": place.project,
                    "subpath": place.subpath,
                    "location": place.location,
                    "previous": {"location": old.location, "projectID": old.project, "subpath": old.subpath.unwrap_or_default()},
                }),
            )?;
            write.execute(
                "UPDATE session_v2 SET directory = ?2, path = ?3, project_id = ?4, time_updated = ?5
                 WHERE id = ?1",
                params![id, place.location.directory, place.subpath, place.project, now],
            )?;
        }

        Change::Staged { revert } => set(write, id, "revert", to_value(revert)?, now)?,
        Change::Cleared {} => set(write, id, "revert", None::<Value>, now)?,
        Change::Committed { to } => rewind(write, id, &to, now)?,

        Change::Enqueued { id: item_id, item } => {
            inbox::add(write, id, &item_id, &item, seq, now)?;
            touch(write, id, now)?;
        }
        Change::Delivered { id: item_id } => {
            if let Some(waiting) = inbox::find(write, &item_id)? {
                inbox::remove(write, &item_id)?;
                if waiting.item.is_message() {
                    transcript::Line { id: item_id, ..line }.add(write, &waiting.item.kind, waiting.item.payload)?;
                }
            }
        }
        Change::Cancelled { id: item } => inbox::remove(write, &item)?,
        Change::DeliveryChanged { id, delivery } => inbox::deliver_as(write, &id, delivery)?,

        Change::Started {} => {
            write
                .execute("UPDATE session_v2 SET time_busy = ?2, time_suspended = ?2 WHERE id = ?1", params![id, now])?;
        }
        Change::Succeeded {} => rest(write, &line, "succeeded", None)?,
        Change::Failed { error } => rest(write, &line, "failed", Some(error))?,
        Change::Interrupted { reason: Reason::User } => rest(write, &line, "interrupted", None)?,
        Change::Interrupted { reason: Reason::Shutdown } => line.forget_retry(write)?,

        Change::Instructions { delta, text, .. } => {
            if let Some(text) = text {
                line.add(write, "system", instructions_notice(&text, &delta))?;
            }
            let state = match State::load(write, id)? {
                Some(mut state) => {
                    state.apply(seq, delta);
                    state
                }
                None => State::new(seq, delta),
            };
            state.save(write, id)?;
        }
        Change::Synthetic { text, description, metadata } => {
            line.add(write, "synthetic", json!({"text": text, "description": description, "metadata": metadata}))?;
        }

        Change::StepStarted { message, agent, model, account, snapshot, started } => {
            line.step_started(write, message, agent, (model, account), snapshot, started)?;
            touch(write, id, now)?;
        }
        Change::FirstToken { message } => {
            line.answer(write, &message, |answer| answer.time.first_token = Some(now))?;
        }
        Change::Streamed { message } => line.answer(write, &message, |answer| answer.time.streamed = Some(now))?,
        Change::StepEnded(end) | Change::StepFailed(end) => {
            let usage = end.cost.zip(end.tokens.clone());
            line.step_ended(write, *end)?;
            touch(write, id, now)?;
            if let Some((cost, tokens)) = usage {
                spend(write, id, cost, &tokens)?;
            }
        }
        Change::RetryScheduled { message, attempt, at, error } => line.retry(write, &message, attempt, at, error)?,

        Change::TextStarted { message, .. } => line.text_started(write, &message)?,
        Change::TextEnded { message, text, native, .. } => line.text_ended(write, &message, text, native)?,
        Change::ReasoningStarted { message, native, .. } => line.reasoning_started(write, &message, native)?,
        Change::ReasoningEnded { message, text, native, .. } => line.reasoning_ended(write, &message, text, native)?,
        Change::ToolInputStarted { message, id, name } => line.input_started(write, &message, id, name)?,
        Change::ToolInputEnded { message, id, text } => line.input_ended(write, &message, &id, text)?,
        Change::ToolCalled { message, id, input, executed, native } => {
            line.called(write, &message, &id, input, executed, native)?;
        }
        Change::ToolSucceeded { message, id, content, metadata, executed, native } => {
            line.settled(write, &message, &id, executed, native, Ok((content, metadata)))?;
        }
        Change::ToolFailed { message, id, error, content, metadata, executed, native } => {
            line.settled(write, &message, &id, executed, native, Err((error, content, metadata)))?;
        }

        Change::ShellStarted { shell, .. } => line.command_started(write, &shell)?,
        Change::ShellEnded { shell, output } => line.command_ended(write, &shell, output)?,

        Change::CompactionStarted { reason, input } => {
            let id = input.unwrap_or_else(|| line.id.clone());
            transcript::Line { id, ..line }.compaction_started(write, reason.name())?;
        }
        Change::CompactionEnded { reason, model, account, text, cost, tokens, keep } => {
            let data = json!({
                "metadata": compaction_metadata(write, id, keep)?,
                "status": "completed",
                "reason": reason,
                "model": model,
                "credentialID": account,
                "summary": text,
                "cost": cost,
                "tokens": tokens,
            });
            line.compaction_ended(write, data)?;
            instruction::begin_epoch(write, id, seq)?;
        }
        Change::CompactionFailed { reason, input, error, cost, tokens } => {
            let data = json!({"status": "failed", "reason": reason, "error": error, "cost": cost, "tokens": tokens});
            let id = input.unwrap_or_else(|| line.id.clone());
            transcript::Line { id, ..line }.compaction_ended(write, data)?;
        }

        Change::UsageRecorded { cost, tokens, .. } => spend(write, id, cost, &tokens)?,

        Change::TextDelta { .. }
        | Change::ReasoningDelta { .. }
        | Change::ToolProgress { .. }
        | Change::CompactionDelta { .. } => {}
    }
    Ok(())
}

fn set(write: &Write, id: &str, field: &str, value: impl rusqlite::ToSql, now: i64) -> Result<()> {
    write.execute(
        &format!("UPDATE session_v2 SET {field} = ?2, time_updated = ?3 WHERE id = ?1"),
        params![id, value, now],
    )?;
    Ok(())
}

fn touch(write: &Write, id: &str, now: i64) -> Result<()> {
    write.prepare_cached("UPDATE session_v2 SET time_updated = ?2 WHERE id = ?1")?.execute(params![id, now])?;
    Ok(())
}

/// The work is over, one way or the other.
fn rest(write: &Write, line: &transcript::Line, outcome: &str, error: Option<Problem>) -> Result<()> {
    line.settle_answer(write, error.as_ref())?;
    line.add(write, "idle", json!({"outcome": outcome, "error": error}))?;
    // Clients compare the time of rest with the time the user last looked, so it must always move on.
    write.execute(
        "UPDATE session_v2 SET idle_outcome = ?2, time_idle = MAX(?3, COALESCE(time_idle + 1, ?3)),
                time_busy = CASE WHEN time_busy > COALESCE(time_idle, -1) THEN time_busy
                                 ELSE MIN(COALESCE(time_busy, ?3), ?3) END,
                time_suspended = NULL, resume_attempts = 0 WHERE id = ?1",
        params![line.session, outcome, line.now],
    )?;
    Ok(())
}

/// What a summary cannot know: which message it ends with, and what still goes on beside the conversation.
fn compaction_metadata(db: &Connection, id: &str, keep: Option<String>) -> Result<Option<Value>> {
    let short = |text: String, limit: usize| {
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        head(&text, limit).map(|start| format!("{start}…")).unwrap_or(text)
    };
    // All that work, and the ten that rested last.
    let mut statement = db.prepare_cached(
        "WITH child AS (
             SELECT id, agent, title, time_updated, time_suspended IS NOT NULL
                    OR EXISTS (SELECT 1 FROM job WHERE child_session_id = session_v2.id) AS works
             FROM session_v2 WHERE parent_id = ?1 AND time_archived IS NULL),
         ranked AS (
             SELECT *, row_number() OVER (PARTITION BY works ORDER BY time_updated DESC, id DESC) AS place FROM child)
         SELECT id, agent, title, works FROM ranked WHERE works OR place <= 10 ORDER BY works DESC, place LIMIT 20",
    )?;
    let subagents = statement.query_map([id], |row| {
        Ok(Subagent {
            id: row.get(0)?,
            agent: row.get(1)?,
            title: row.get::<_, Option<String>>(2)?.map(|title| short(title, 120)),
            status: if row.get(3)? { "running" } else { "idle" }.to_owned(),
        })
    })?;
    let subagents = subagents.collect::<Result<Vec<_>, _>>()?;
    let mut statement = db.prepare_cached(
        "SELECT id, title FROM job WHERE session_id = ?1 AND kind = 'shell' ORDER BY time_created, id LIMIT 20",
    )?;
    let commands = statement.query_map([id], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))?;
    let commands = commands.collect::<Result<Vec<_>, _>>()?.into_iter().map(
        |(shell, command)| json!({"kind": "shell", "sessionID": id, "shellID": shell, "command": short(command, 200)}),
    );
    let commands: Vec<_> = commands.collect();
    let mut metadata = Map::new();
    metadata.extend(keep.map(|keep| ("keepID".to_owned(), keep.into())));
    if !subagents.is_empty() {
        metadata.insert("subagents".to_owned(), serde_json::to_value(subagents)?);
    }
    if !commands.is_empty() {
        metadata.insert("background".to_owned(), commands.into());
    }
    Ok((!metadata.is_empty()).then(|| metadata.into()))
}

/// Deletes the message `to` and everything after it, and whatever was sent since then.
fn rewind(write: &mut Write, id: &str, to: &str, now: i64) -> Result<()> {
    let (boundary, _) = super::message::one(write, id, to)?;
    // It needs the messages that are about to go.
    instruction::rewind(write, id, boundary)?;
    write.execute("DELETE FROM session_message WHERE session_id = ?1 AND seq >= ?2", params![id, boundary])?;
    write.execute("DELETE FROM session_inbox WHERE session_id = ?1 AND enqueued_seq >= ?2", params![id, boundary])?;
    let last: Option<(i64, String)> = write
        .query_row(
            "SELECT time_created, data ->> '$.outcome' FROM session_message
             WHERE session_id = ?1 AND type = 'idle' ORDER BY seq DESC LIMIT 1",
            [id],
            |row| row.try_into(),
        )
        .optional()?;
    let (idle, outcome) = last.unzip();
    // `time_busy` is kept only while somebody works on the session, or if it was busy before it came to rest.
    write.execute(
        "UPDATE session_v2 SET revert = NULL, doorbell = 0, time_updated = ?2, idle_outcome = ?3, time_idle = ?4,
                time_busy = CASE WHEN time_busy > COALESCE(time_idle, -1) THEN time_busy
                                 WHEN ?4 IS NULL THEN NULL ELSE MIN(COALESCE(time_busy, ?4), ?4) END WHERE id = ?1",
        params![id, now, outcome, idle],
    )?;
    Ok(())
}

/// Adds to what the session has cost and tells the new sum.
fn spend(write: &mut Write, id: &str, cost: f64, tokens: &Tokens) -> Result<()> {
    write.execute(
        "UPDATE session_v2 SET cost = cost + ?2, tokens_input = tokens_input + ?3, tokens_output = tokens_output + ?4,
                tokens_reasoning = tokens_reasoning + ?5, tokens_cache_read = tokens_cache_read + ?6,
                tokens_cache_write = tokens_cache_write + ?7 WHERE id = ?1",
        params![id, cost, tokens.input, tokens.output, tokens.reasoning, tokens.cache.read, tokens.cache.write],
    )?;
    let session = get(write, id)?;
    let sum = json!({"sessionID": id, "cost": session.cost, "tokens": session.tokens});
    write.announce(Event::new("session.usage.updated", sum));
    Ok(())
}

fn instructions_notice(text: &str, delta: &Map<String, Value>) -> Value {
    let sources: Vec<_> = delta.keys().cloned().collect();
    json!({
        "text": text,
        "description": format!("Instructions updated: {}", sources.join(", ")),
        "metadata": {"notice": "instructions", "instructionSources": sources, "instructionDelta": delta},
    })
}

fn column(value: &Option<impl Serialize>) -> Result<Option<Value>> {
    Ok(value.as_ref().map(to_value).transpose()?)
}
