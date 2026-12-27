//! Sessions as records: making, reading, changing and deleting them.

pub mod change;
mod fork;
mod import;
pub mod inbox;
pub mod instruction;
pub mod list;
mod live;
mod media;
pub mod message;
pub mod plain;
pub mod stats;
pub mod stored;
mod transcript;

use std::path::Path;
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension, Row};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use serde_with::skip_serializing_none;

use crate::db::Database;
use crate::error::{Error, Result};
use crate::id;
use crate::project::{Location, Projects, relative};
use crate::snapshot::FileDiff;
pub use change::Change;
use change::{Created, record};
pub use fork::boundary;
pub use import::Import;
pub use list::{Filter, Page, Paging};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Session.ID")]
pub struct SessionId(#[serde(deserialize_with = "session_id")] pub String);

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename = "Session.Message.ID")]
pub struct MessageId(#[serde(deserialize_with = "message_id")] pub String);

fn session_id<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    starting_with("ses", input)
}

fn message_id<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    starting_with("msg_", input)
}

pub fn starting_with<'de, D: Deserializer<'de>>(start: &str, input: D) -> Result<String, D::Error> {
    let id = String::deserialize(input)?;
    match id.starts_with(start) {
        true => Ok(id),
        false => Err(serde::de::Error::custom(format!("Expected a string starting with \"{start}\""))),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Agent.ID")]
pub struct AgentId(pub String);

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Model.Ref")]
pub struct Model {
    pub id: String,
    #[serde(rename = "providerID")]
    pub provider: String,
    pub variant: Option<String>,
}

impl Model {
    /// The same model with its variant spelled out.
    pub fn full(self) -> Self {
        Self { variant: self.variant.or_else(|| Some("default".to_owned())), ..self }
    }
}

/// Notes of the client. The server only keeps them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Session.Metadata")]
pub struct Metadata(pub Map<String, Value>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Permission.Ruleset")]
pub struct Rules(pub Vec<Rule>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Permission.Rule")]
pub struct Rule {
    pub action: String,
    pub resource: String,
    pub effect: Effect,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Permission.Effect", rename_all = "lowercase")]
pub enum Effect {
    Allow,
    Deny,
    Ask,
}

/// A session the way clients see it.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Session {
    pub id: String,
    #[serde(rename = "parentID")]
    pub parent: Option<String>,
    pub fork: Option<Fork>,
    #[serde(rename = "projectID")]
    pub project: String,
    pub agent: Option<AgentId>,
    pub model: Option<Model>,
    pub cost: f64,
    pub tokens: Tokens,
    pub outcome: Option<String>,
    pub time: Times,
    pub title: Option<String>,
    pub subpath: Option<String>,
    pub metadata: Option<Metadata>,
    pub permissions: Option<Rules>,
    pub revert: Option<Revert>,
    pub location: Location,
}

/// Where the beginning of a session was copied from.
#[derive(Debug, Clone, Serialize)]
pub struct Fork {
    #[serde(rename = "sessionID")]
    pub session: String,
    pub boundary: Boundary,
}

/// Up to which message a conversation was copied.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Boundary {
    Before {
        #[serde(rename = "messageID")]
        message: String,
    },
    Through {
        #[serde(rename = "messageID")]
        message: String,
    },
}

/// Files that were brought back to an earlier state.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Revert {
    /// The first message that is taken back.
    #[serde(rename = "messageID")]
    pub message: String,
    /// Very old versions of opencode could take back a part of a message.
    #[serde(rename = "partID", default)]
    pub part: Option<String>,
    /// The files as they were, to undo it. Nothing if they were not touched.
    pub snapshot: Option<String>,
    pub files: Option<Vec<FileDiff>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub reasoning: i64,
    pub cache: Cache,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Cache {
    pub read: i64,
    pub write: i64,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Times {
    pub created: i64,
    updated: i64,
    busy: Option<i64>,
    idle: Option<i64>,
    viewed: Option<i64>,
    archived: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct New {
    id: Option<SessionId>,
    #[serde(rename = "parentID")]
    parent: Option<SessionId>,
    title: Option<String>,
    agent: Option<AgentId>,
    model: Option<Model>,
    location: Option<Location>,
    metadata: Option<Metadata>,
    permissions: Option<Rules>,
}

impl New {
    /// A session that works for `parent`.
    pub fn child(parent: &str, title: String, agent: String, model: Option<Model>) -> Self {
        Self {
            id: None,
            parent: Some(SessionId(parent.to_owned())),
            title: Some(title),
            agent: Some(AgentId(agent)),
            model,
            location: None,
            metadata: None,
            permissions: None,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename = "object")]
pub struct Update {
    pub title: Option<String>,
    metadata: Option<Metadata>,
    permissions: Option<Rules>,
    archived: Option<bool>,
}

pub struct Sessions {
    db: Database,
    /// Noted in every new session.
    version: &'static str,
    pub projects: Arc<Projects>,
}

impl Sessions {
    pub fn new(db: Database, version: &'static str, projects: Arc<Projects>) -> Self {
        Self { db, version, projects }
    }

    /// Makes a session in `new.location`, or in `here` when none is given. With an ID that is already taken it returns
    /// that session unchanged, so a client may safely ask twice.
    pub async fn create(&self, new: New, here: Location) -> Result<Session> {
        let id = new.id.map_or_else(|| id::descending("ses"), |id| id.0);
        if let Some(session) = self.find(&id).await? {
            return Ok(session);
        }
        let parent = match new.parent {
            Some(SessionId(parent)) => Some(self.get(&parent).await?),
            None => None,
        };
        let location = match &parent {
            Some(parent) if !Path::new(&parent.location.directory).is_dir() => {
                return Err(Error::Refused(format!(
                    "Session folder {} no longer exists. Move this session to an existing folder with session.move or \
                     recreate it, then retry.",
                    parent.location.directory
                )));
            }
            Some(parent) => parent.location.clone(),
            None => new.location.map_or(here, |location| Location::new(location.directory)),
        };
        let project = self.projects.resolve(&location.directory).await?;
        let (inherited, parent) =
            parent.map_or((None, None), |parent| (Some((parent.metadata, parent.permissions)), Some(parent.id)));
        let (metadata, permissions) = inherited.unwrap_or_default();
        let created = Created {
            slug: slug(),
            version: self.version,
            subpath: relative(&project.directory, Path::new(&location.directory)),
            project: project.id,
            parent,
            location: location.clone(),
            title: new.title,
            agent: new.agent,
            metadata: new.metadata.or(metadata),
            permissions: new.permissions.or(permissions),
            model: new.model,
        };
        let change = move |write: &mut crate::db::Write| {
            if find(write, &id)?.is_none() {
                record(write, &id, Some(location), Change::Created(Box::new(created)))?;
            }
            get(write, &id)
        };
        self.db.write(change).await
    }

    pub async fn get(&self, id: &str) -> Result<Session> {
        self.find(id).await?.ok_or_else(|| Error::SessionNotFound(id.to_owned()))
    }

    async fn find(&self, id: &str) -> Result<Option<Session>> {
        let id = id.to_owned();
        self.db.read(move |db| find(db, &id)).await
    }

    pub async fn update(&self, id: String, update: Update) -> Result<()> {
        let change = move |write: &mut crate::db::Write| {
            let archived = get(write, &id)?.time.archived.is_some();
            let archive = update.archived.filter(|wanted| *wanted != archived);
            let changes = [
                update.title.filter(|title| !title.is_empty()).map(|title| Change::Renamed { title }),
                update.metadata.map(|metadata| Change::Metadata { metadata }),
                update.permissions.map(|permissions| Change::Permissions { permissions }),
                archive.map(|archive| if archive { Change::Archived {} } else { Change::Unarchived {} }),
            ];
            changes.into_iter().flatten().try_for_each(|change| record(write, &id, None, change))
        };
        self.db.write(change).await
    }

    pub async fn select_agent(&self, id: String, agent: AgentId, place: Option<Location>) -> Result<()> {
        let change = move |write: &mut crate::db::Write| {
            let previous = get(write, &id)?.agent;
            if previous.as_ref() == Some(&agent) {
                return Ok(());
            }
            record(write, &id, place, Change::Agent { agent, previous })
        };
        self.db.write(change).await
    }

    pub async fn select_model(&self, id: String, model: Model, place: Option<Location>) -> Result<()> {
        let change = move |write: &mut crate::db::Write| {
            let previous = get(write, &id)?.model;
            if previous.as_ref() == Some(&model.clone().full()) {
                return Ok(());
            }
            record(write, &id, place, Change::Model { model, previous })
        };
        self.db.write(change).await
    }

    /// The user has seen what the session did up to `idle`, the time it last came to rest.
    pub async fn view(&self, id: String, idle: i64) -> Result<()> {
        let change = move |write: &mut crate::db::Write| {
            let time = get(write, &id)?.time;
            if time.idle.is_none_or(|last| idle > last) || time.viewed.is_some_and(|viewed| idle <= viewed) {
                return Ok(());
            }
            record(write, &id, None, Change::Viewed { idle })
        };
        self.db.write(change).await
    }

    /// The session and everything that was started from it.
    pub async fn family(&self, id: &str) -> Result<Vec<String>> {
        let mut family = vec![id.to_owned()];
        self.db
            .read(move |db| {
                let mut done = 0;
                while let Some(id) = family.get(done) {
                    family.extend(children(db, id)?);
                    done += 1;
                }
                Ok(family)
            })
            .await
    }

    /// The sessions that were started from this one and work in `directory`.
    pub async fn children_in(&self, id: &str, directory: &str) -> Result<Vec<String>> {
        let (id, directory) = (id.to_owned(), directory.to_owned());
        self.db
            .read(move |db| {
                let mut statement =
                    db.prepare_cached("SELECT id FROM session_v2 WHERE parent_id = ?1 AND directory = ?2")?;
                Ok(statement.query_map([id, directory], |row| row.get(0))?.collect::<Result<_, _>>()?)
            })
            .await
    }

    /// Deletes the session and everything that was started from it.
    pub async fn delete(&self, id: String) -> Result<()> {
        let change = move |write: &mut crate::db::Write| {
            get(write, &id)?;
            let mut family = vec![id];
            while let Some(id) = family.pop() {
                family.extend(children(write, &id)?);
                record(write, &id, None, Change::Deleted {})?;
            }
            Ok(())
        };
        self.db.write(change).await
    }

    pub async fn list(&self, filter: Filter, paging: Paging) -> Result<Page> {
        self.db.read(move |db| list::list(db, filter, paging)).await
    }
}

/// A name for a session that is easy to say.
fn slug() -> String {
    petname::petname(2, "-").unwrap_or_default()
}

fn children(db: &Connection, id: &str) -> Result<Vec<String>> {
    let mut statement = db.prepare_cached("SELECT id FROM session_v2 WHERE parent_id = ?1")?;
    Ok(statement.query_map([id], |row| row.get(0))?.collect::<Result<_, _>>()?)
}

pub fn get(db: &Connection, id: &str) -> Result<Session> {
    find(db, id)?.ok_or_else(|| Error::SessionNotFound(id.to_owned()))
}

pub fn find(db: &Connection, id: &str) -> Result<Option<Session>> {
    let mut statement = db.prepare_cached("SELECT * FROM session_v2 WHERE id = ?1")?;
    Ok(statement.query_row([id], session).optional()?)
}

fn session(row: &Row) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get("id")?,
        parent: row.get("parent_id")?,
        fork: row
            .get::<_, Option<String>>("fork_session_id")?
            .zip(parsed(row, "fork_boundary")?)
            .map(|(session, boundary)| Fork { session, boundary }),
        project: row.get("project_id")?,
        agent: row.get::<_, Option<String>>("agent")?.map(AgentId),
        model: parsed::<Model>(row, "model")?.map(Model::full),
        cost: row.get("cost")?,
        tokens: Tokens {
            input: row.get("tokens_input")?,
            output: row.get("tokens_output")?,
            reasoning: row.get("tokens_reasoning")?,
            cache: Cache { read: row.get("tokens_cache_read")?, write: row.get("tokens_cache_write")? },
        },
        outcome: row.get("idle_outcome")?,
        time: Times {
            created: row.get("time_created")?,
            updated: row.get("time_updated")?,
            busy: row.get("time_busy")?,
            idle: row.get("time_idle")?,
            viewed: row.get("time_viewed")?,
            archived: row.get("time_archived")?,
        },
        title: row.get("title")?,
        subpath: row.get::<_, Option<String>>("path")?.filter(|path| !path.is_empty()),
        metadata: parsed(row, "metadata")?.and_then(shown),
        permissions: parsed(row, "permission")?,
        revert: revert(row)?,
        location: Location { directory: row.get("directory")? },
    })
}

/// Where opencode notes the folder that an agent has changed to. Clients do not see it.
const FOLDER: &str = "$opencode_experimental_cwd";

fn shown(mut metadata: Metadata) -> Option<Metadata> {
    let noted = metadata.0.shift_remove(FOLDER).is_some();
    (!noted || !metadata.0.is_empty()).then_some(metadata)
}

/// In older rows the files have another name for their path.
fn revert(row: &Row) -> rusqlite::Result<Option<Revert>> {
    let Some(mut value) = row.get::<_, Option<Value>>("revert")? else { return Ok(None) };
    for file in value["files"].as_array_mut().into_iter().flatten().filter_map(Value::as_object_mut) {
        if let Some(path) = file.shift_remove("path") {
            file.entry("file").or_insert(path);
        }
    }
    read(value).map(Some)
}

/// A column that holds JSON.
fn parsed<T: serde::de::DeserializeOwned>(row: &Row, name: &str) -> rusqlite::Result<Option<T>> {
    let Some(value) = row.get::<_, Option<Value>>(name)? else { return Ok(None) };
    read(value).map(Some)
}

fn read<T: serde::de::DeserializeOwned>(value: Value) -> rusqlite::Result<T> {
    let broken = |error| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error));
    serde_json::from_value(value).map_err(broken)
}
