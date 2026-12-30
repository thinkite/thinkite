//! The lines of a conversation. Rows hold everything but the ID and the kind; the parts of an answer have rows of
//! their own, so that a long answer is not rewritten with every step.

use std::borrow::Cow;

use rusqlite::{Connection, params, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use super::change::Trigger;
use super::inbox::{Delivery, Item, Waiting};
use super::instruction::{Hashes, State};
use super::{Model, Tokens, live, plain};
use crate::attachment::{Attachment, Mention};
use crate::error::{Error, Result};
use crate::project::Location;

/// Something the provider wants back unchanged, such as the signature of its reasoning.
pub type Native = Map<String, Value>;

/// What went wrong, for the client and for the model.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Problem {
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    pub status: Option<u16>,
    pub response: Option<Response>,
    #[serde(rename = "retryAfterMs")]
    pub retry_after: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub body: String,
}

impl Problem {
    pub fn new(kind: &str, message: impl Into<String>) -> Self {
        Self { kind: kind.to_owned(), message: message.into(), status: None, response: None, retry_after: None }
    }

    /// Somebody or something cut it short.
    pub fn aborted(message: impl Into<String>) -> Self {
        Self::new("aborted", message)
    }
}

impl From<crate::error::Error> for Problem {
    /// Something that is not the model's fault and that nobody expected.
    fn from(error: crate::error::Error) -> Self {
        // A session that was just deleted has nothing more to tell.
        if !matches!(error, crate::error::Error::SessionNotFound(_)) {
            tracing::error!("{error:?}");
        }
        Self::new("unknown", error.to_string())
    }
}

/// What the model reads. Everything else in the conversation is only for the user.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Message {
    User(Box<User>),
    Synthetic {
        text: String,
    },
    System {
        text: String,
    },
    #[serde(rename = "location-switched")]
    Moved {
        location: Location,
    },
    ModelSwitched {
        model: Model,
        previous: Option<Model>,
    },
    /// A command of the user. A note tells the model about it.
    Shell,
    Assistant(Box<Assistant>),
    Compaction(Box<Compaction>),
    #[serde(other)]
    Other,
}

/// What the user writes, with everything that comes along.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct User {
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<Attachment>,
    /// Agents the text mentions.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<UsedSkill>,
    pub metadata: Option<super::Metadata>,
}

/// Notes in the metadata of a message which session it came from.
const ORIGIN: &str = "sessionOrigin";

/// The metadata of a message that the agent of the session `from` wrote.
pub fn origin(from: &str) -> super::Metadata {
    super::Metadata(Map::from_iter([(ORIGIN.to_owned(), json!({"sessionID": from}))]))
}

impl User {
    /// The text as the model reads it. What another session wrote looks like a message of the user otherwise.
    pub fn words(&self) -> Cow<'_, str> {
        let origin = || self.metadata.as_ref()?.0.get(ORIGIN)?.get("sessionID")?.as_str();
        origin().map_or(Cow::Borrowed(&self.text), |from| {
            format!("[From session {from} — respond normally here, do not reply back unless asked]\n\n{}", self.text)
                .into()
        })
    }
}

/// A skill the user brings up. The text is only there the first time a message mentions it.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsedSkill {
    pub id: String,
    pub name: String,
    pub text: Option<String>,
    pub mention: Option<Mention>,
}

/// A summary that takes the place of everything before it.
#[derive(Debug, Clone, Deserialize)]
pub struct Compaction {
    status: String,
    #[serde(default)]
    pub summary: String,
    metadata: Option<Value>,
}

/// What still went on when a summary was written.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Beside {
    pub subagents: Vec<Subagent>,
    pub background: Vec<Command>,
}

#[skip_serializing_none]
#[derive(Debug, Serialize, Deserialize)]
pub struct Subagent {
    pub id: String,
    pub agent: Option<String>,
    pub title: Option<String>,
    pub status: String,
}

#[derive(Debug, Deserialize)]
pub struct Command {
    #[serde(rename = "shellID")]
    pub shell: String,
    pub command: String,
}

impl Compaction {
    pub fn is_completed(&self) -> bool {
        self.status == "completed"
    }

    /// The newest messages from before the summary, word for word.
    pub fn recent(&self) -> &str {
        self.metadata.as_ref().and_then(|metadata| metadata["recent"].as_str()).unwrap_or_default()
    }

    pub fn beside(&self) -> Beside {
        self.metadata.as_ref().and_then(|metadata| Beside::deserialize(metadata).ok()).unwrap_or_default()
    }
}

/// Unless both are known, nothing speaks against it.
pub fn is_same_account(recorded: Option<&str>, current: Option<&str>) -> bool {
    recorded.zip(current).is_none_or(|(recorded, current)| recorded == current)
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Assistant {
    pub time: AssistantTimes,
    pub agent: String,
    pub model: Model,
    #[serde(rename = "credentialID")]
    pub account: Option<String>,
    #[serde(default)]
    pub content: Vec<Part>,
    pub snapshot: Option<Snapshots>,
    pub finish: Option<String>,
    #[serde(rename = "rawFinish")]
    pub raw_finish: Option<String>,
    pub cost: Option<f64>,
    pub tokens: Option<Tokens>,
    pub error: Option<Problem>,
    pub retry: Option<Retry>,
    /// What the provider said about the whole answer.
    pub native: Option<Native>,
    pub metadata: Option<Value>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantTimes {
    pub created: i64,
    pub first_token: Option<i64>,
    pub streamed: Option<i64>,
    pub completed: Option<i64>,
}

/// The files of the project before and after a step, as git trees.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Snapshots {
    pub start: Option<String>,
    pub end: Option<String>,
    pub files: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Retry {
    pub attempt: u32,
    pub at: i64,
    pub error: Problem,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Part {
    Text { text: String, native: Option<Native> },
    Reasoning { text: String, native: Option<Native>, time: PartTimes },
    Tool(Box<ToolPart>),
}

impl Part {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Text { .. } => "text",
            Self::Reasoning { .. } => "reasoning",
            Self::Tool(_) => "tool",
        }
    }
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolPart {
    pub id: String,
    pub name: String,
    /// Whether the provider ran the tool itself.
    pub executed: Option<bool>,
    pub native: Option<Native>,
    pub time: PartTimes,
    pub state: ToolState,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PartTimes {
    pub created: i64,
    pub ran: Option<i64>,
    pub completed: Option<i64>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ToolState {
    /// The model is still writing the arguments.
    Streaming {
        input: String,
    },
    Running {
        input: Value,
        metadata: Native,
    },
    Completed {
        input: Value,
        content: Vec<Content>,
        metadata: Option<Native>,
    },
    Error {
        input: Value,
        error: Problem,
        content: Option<Vec<Content>>,
        metadata: Option<Native>,
    },
}

/// What a tool gives back.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Content {
    Text { text: String },
    File { uri: String, mime: String, name: Option<String> },
}

impl Content {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }
}

/// A row of the conversation the way clients see it.
fn message(id: String, kind: String, mut data: Value, parts: Vec<Value>) -> Value {
    if let Some(fields) = data.as_object_mut() {
        fields.shift_insert(0, "id".to_owned(), id.into());
        if kind == "assistant" {
            // Imported answers keep their parts themselves.
            let content = fields.entry("content").or_insert_with(|| json!([]));
            let within = content.as_array_mut().map(std::mem::take).unwrap_or_default();
            *content = parts.into_iter().chain(within).collect();
        }
        fields.insert("type".to_owned(), kind.into());
    }
    data
}

const COLUMNS: &str = "SELECT id, type, data, seq FROM session_message";

/// Runs a query on `session_message` and puts the parts into the answers.
fn select(db: &Connection, rest: &str, values: &[&dyn rusqlite::ToSql]) -> Result<Vec<(i64, Value)>> {
    let mut statement = db.prepare_cached(&format!("{COLUMNS} {rest}"))?;
    let mut parts = db.prepare_cached("SELECT data FROM session_part WHERE message_id = ?1 ORDER BY ordinal")?;
    let mut rows = statement.query(params_from_iter(values))?;
    let mut found = vec![];
    while let Some(row) = rows.next()? {
        let (id, kind): (String, String) = (row.get(0)?, row.get(1)?);
        let content = match kind.as_str() {
            "assistant" => parts.query_map([&id], |row| row.get(0))?.collect::<Result<_, _>>()?,
            _ => vec![],
        };
        found.push((row.get(3)?, message(id, kind, row.get(2)?, content)));
    }
    Ok(found)
}

/// The conversation as it stands: the latest summary and everything after it. Notices about instructions that are part of
/// the system prompt by now are left out.
pub fn current(db: &Connection, session: &str) -> Result<Vec<Value>> {
    let epoch = State::load(db, session)?.map_or(i64::MAX, |state| state.epoch);
    let summary: Option<i64> = db
        .prepare_cached(
            "SELECT MAX(seq) FROM session_message
             WHERE session_id = ?1 AND type = 'compaction' AND data ->> '$.status' = 'completed'",
        )?
        .query_row([session], |row| row.get(0))?;
    let mut rows = select(
        db,
        "WHERE session_id = ?1 AND seq >= ?2
         AND NOT (type = 'system' AND seq < ?3 AND data ->> '$.metadata.notice' IS 'instructions') ORDER BY seq",
        &[&session, &summary.unwrap_or(0), &epoch],
    )?;
    if summary.is_some()
        && let Some((seq, first)) = rows.first_mut()
        && let Some(keep) = first["metadata"]["keepID"].as_str()
    {
        let kept = select(
            db,
            "WHERE session_id = ?1 AND seq < ?2
             AND seq >= (SELECT seq FROM session_message WHERE id = ?3 AND session_id = ?1) ORDER BY seq",
            &[&session, seq, &keep],
        )?;
        let kept: Vec<Message> =
            kept.into_iter().map(|(_, message)| serde_json::from_value(message)).collect::<Result<_, _>>()?;
        first["metadata"]["recent"] = plain::join(&kept).into();
    }
    Ok(rows.into_iter().map(|(_, message)| message).collect())
}

/// What the model is told of the conversation.
pub fn history(db: &Connection, session: &str) -> Result<Vec<(String, Message)>> {
    let typed = |value: Value| {
        let id = value["id"].as_str().unwrap_or_default().to_owned();
        Ok((id, serde_json::from_value(value)?))
    };
    current(db, session)?.into_iter().map(typed).collect()
}

/// One message the way clients see it.
pub fn shown(db: &Connection, session: &str, id: &str) -> Result<Value> {
    let (_, mut message) = one(db, session, id)?;
    live::complete(db, &mut message)?;
    Ok(message)
}

/// One message of the session, with its place in the history.
pub fn one(db: &Connection, session: &str, id: &str) -> Result<(i64, Value)> {
    let found = select(db, "WHERE id = ?1 AND session_id = ?2", &[&id, &session])?.pop();
    found.ok_or_else(|| Error::MessageNotFound { session: session.to_owned(), message: id.to_owned() })
}

/// All messages from the event `seq` on, with their places.
pub fn since(db: &Connection, session: &str, seq: i64) -> Result<Vec<(i64, Value)>> {
    select(db, "WHERE session_id = ?1 AND seq >= ?2 ORDER BY seq", &[&session, &seq])
}

/// What the notices after the event `from`, up to and including `to`, told about instructions.
pub(super) fn notices(db: &Connection, session: &str, from: i64, to: i64) -> Result<Vec<(i64, Hashes)>> {
    let mut statement = db.prepare_cached(
        "SELECT seq, data -> '$.metadata.instructionDelta' FROM session_message
         WHERE session_id = ?1 AND type = 'system' AND seq > ?2 AND seq <= ?3
         AND data ->> '$.metadata.notice' = 'instructions' ORDER BY seq",
    )?;
    let rows = statement.query_map(params![session, from, to], |row| Ok((row.get(0)?, row.get::<_, Value>(1)?)))?;
    let mut found = vec![];
    for row in rows {
        let (seq, delta) = row?;
        found.push((seq, serde_json::from_value(delta)?));
    }
    Ok(found)
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = r#""asc" | "desc""#, rename_all = "lowercase")]
pub enum Order {
    Asc,
    Desc,
}

/// Where one page of messages ends and which way to go on from there.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cursor {
    pub id: String,
    pub order: Order,
    pub direction: Direction,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Previous,
    Next,
}

/// Up to `limit` messages in `order`, starting after or before the message in `cursor`.
pub fn page(
    db: &Connection,
    session: &str,
    order: Order,
    limit: i64,
    kind: Option<&str>,
    cursor: Option<&Cursor>,
) -> Result<Vec<Value>> {
    let backwards = cursor.is_some_and(|cursor| cursor.direction == Direction::Previous);
    let ascending = (order == Order::Asc) != backwards;
    let (compare, sort) = if ascending { (">", "ASC") } else { ("<", "DESC") };
    let after = cursor.map(|cursor| cursor.id.as_str());
    let mut rows = select(
        db,
        &format!(
            "WHERE session_id = ?1 AND (?2 IS NULL OR type = ?2)
             AND (?3 IS NULL OR seq {compare} (SELECT seq FROM session_message WHERE id = ?3 AND session_id = ?1))
             ORDER BY seq {sort} LIMIT ?4"
        ),
        &[&session, &kind, &after, &limit],
    )?;
    if backwards {
        rows.reverse();
    }
    let mut messages: Vec<_> = rows.into_iter().map(|(_, message)| message).collect();
    messages.iter_mut().try_for_each(|message| live::complete(db, message))?;
    Ok(messages)
}

/// Adds a line. Its place is that of the event `seq` that brought it.
pub fn add(db: &Connection, session: &str, id: &str, kind: &str, seq: i64, now: i64, data: &Value) -> Result<()> {
    db.prepare_cached(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)",
    )?
    .execute(params![id, session, kind, seq, now, data])?;
    Ok(())
}

/// Whether nothing is still being added to it.
pub fn is_settled(message: &Value) -> bool {
    match message["type"].as_str() {
        Some("assistant") => message.pointer("/time/completed").is_some(),
        Some("shell" | "compaction") => message["status"] != "running",
        _ => true,
    }
}

pub fn exists(db: &Connection, id: &str) -> Result<bool> {
    Ok(db.prepare_cached("SELECT 1 FROM session_message WHERE id = ?1")?.exists([id])?)
}

/// The answer `id`, without its parts.
pub fn assistant(db: &Connection, id: &str) -> Result<Option<Assistant>> {
    let data: Option<Value> = first(db, "SELECT data FROM session_message WHERE id = ?1 AND type = 'assistant'", id)?;
    Ok(data.map(serde_json::from_value).transpose()?)
}

/// The newest answer of the session.
pub fn latest_assistant(db: &Connection, session: &str) -> Result<Option<(String, Assistant)>> {
    let id: Option<String> = db
        .prepare_cached(
            "SELECT id FROM session_message WHERE session_id = ?1 AND type = 'assistant' ORDER BY seq DESC LIMIT 1",
        )?
        .query_map([session], |row| row.get(0))?
        .next()
        .transpose()?;
    let Some(id) = id else { return Ok(None) };
    Ok(assistant(db, &id)?.map(|found| (id, found)))
}

fn first<T: serde::de::DeserializeOwned>(db: &Connection, query: &str, key: &str) -> Result<Option<T>> {
    let data: Option<Value> = db.prepare_cached(query)?.query_map([key], |row| row.get(0))?.next().transpose()?;
    Ok(data.map(serde_json::from_value).transpose()?)
}

/// Stores a changed answer. Its parts stay where they are.
pub fn update_assistant(db: &Connection, id: &str, assistant: &Assistant, now: i64) -> Result<()> {
    let mut data = serde_json::to_value(assistant)?;
    data["content"] = json!([]);
    db.prepare_cached("UPDATE session_message SET data = ?2, time_updated = ?3 WHERE id = ?1")?
        .execute(params![id, data, now])?;
    Ok(())
}

pub fn add_part(db: &Connection, session: &str, message: &str, part: &Part, now: i64) -> Result<()> {
    let call = match part {
        Part::Tool(tool) => Some(&tool.id),
        _ => None,
    };
    db.prepare_cached(
        "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
         SELECT ?1, ?2, COALESCE(MAX(ordinal) + 1, 0), ?3, ?4, ?5, ?5, ?6 FROM session_part WHERE message_id = ?1",
    )?
    .execute(params![message, session, part.kind(), call, now, serde_json::to_value(part)?])?;
    Ok(())
}

/// The last part of this kind, or the call `call`.
pub fn part(db: &Connection, message: &str, kind: &str, call: Option<&str>) -> Result<Option<(i64, Part)>> {
    let found: Option<(i64, Value)> = db
        .prepare_cached(
            "SELECT ordinal, data FROM session_part
             WHERE message_id = ?1 AND type = ?2 AND (?3 IS NULL OR call_id = ?3) ORDER BY ordinal DESC LIMIT 1",
        )?
        .query_map(params![message, kind, call], |row| Ok((row.get(0)?, row.get(1)?)))?
        .next()
        .transpose()?;
    Ok(found.map(|(ordinal, data)| serde_json::from_value(data).map(|part| (ordinal, part))).transpose()?)
}

pub fn update_part(db: &Connection, message: &str, ordinal: i64, part: &Part, now: i64) -> Result<()> {
    db.prepare_cached("UPDATE session_part SET data = ?3, time_updated = ?4 WHERE message_id = ?1 AND ordinal = ?2")?
        .execute(params![message, ordinal, serde_json::to_value(part)?, now])?;
    Ok(())
}

/// Answers since the last summary that were never finished, with the tools in them that nobody runs any more.
pub fn unfinished(db: &Connection, session: &str) -> Result<Vec<(String, Vec<ToolPart>)>> {
    let mut statement = db.prepare_cached(
        "SELECT id FROM session_message WHERE session_id = ?1 AND type = 'assistant'
         AND data ->> '$.time.completed' IS NULL AND seq >= COALESCE((
             SELECT MAX(seq) FROM session_message
             WHERE session_id = ?1 AND type = 'compaction' AND data ->> '$.status' = 'completed'), 0) ORDER BY seq",
    )?;
    let answers = statement.query_map([session], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    let mut parts = db.prepare_cached(
        "SELECT data FROM session_part WHERE message_id = ?1 AND type = 'tool'
         AND data ->> '$.state.status' IN ('streaming', 'running') ORDER BY ordinal",
    )?;
    let mut found = vec![];
    for id in answers {
        let mut tools = vec![];
        for data in parts.query_map([&id], |row| row.get::<_, Value>(0))? {
            if let Part::Tool(tool) = serde_json::from_value(data?)? {
                tools.push(*tool);
            }
        }
        found.push((id, tools));
    }
    Ok(found)
}

/// Summaries that nobody writes any more, the newest first.
pub fn unfinished_summaries(db: &Connection, session: &str) -> Result<Vec<(String, Trigger)>> {
    let mut statement = db.prepare_cached(
        "SELECT id, data ->> '$.reason' = 'manual' FROM session_message
         WHERE session_id = ?1 AND type = 'compaction' AND data ->> '$.status' = 'running' ORDER BY seq DESC",
    )?;
    let rows = statement
        .query_map([session], |row| Ok((row.get(0)?, if row.get(1)? { Trigger::Manual } else { Trigger::Auto })))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A message that is part of the conversation already, the way it once waited.
pub fn delivered(db: &Connection, id: &str) -> Result<Option<Waiting>> {
    let Some((_, Value::Object(mut payload))) = select(db, "WHERE id = ?1", &[&id])?.pop() else { return Ok(None) };
    let session = db.query_row("SELECT session_id FROM session_message WHERE id = ?1", [id], |row| row.get(0))?;
    let time = payload.shift_remove("time").unwrap_or_default();
    let kind = payload.shift_remove("type").unwrap_or_default();
    payload.shift_remove("id");
    let kind = kind.as_str().unwrap_or_default().to_owned();
    let item = Item { kind, payload: payload.into(), delivery: Delivery::Steer };
    Ok(Some(Waiting { id: id.to_owned(), session, time, item }))
}
