//! Messages of the user on their way to the agent.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::to_value;
use serde_with::skip_serializing_none;

use super::{Engine, Log, rewind, ring};
use crate::attachment::{self, Mention, Named};
use crate::error::{Error, Result};
use crate::session::inbox::{self, Delivery, Item, Waiting};
use crate::session::message::{self, UsedSkill, User};
use crate::session::{Change, MessageId, Metadata};
use crate::skill;
use crate::{id, pause};

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct Send {
    id: Option<MessageId>,
    text: String,
    metadata: Option<Metadata>,
    delivery: Option<Delivery>,
    /// Whether the agent should start working on it. It does unless told otherwise.
    resume: Option<bool>,
    files: Option<Vec<Named>>,
    agents: Option<Vec<MentionedAgent>>,
    skills: Option<Vec<NamedSkill>>,
}

impl Send {
    /// What the agent of the session `from` writes to another session.
    pub fn from_session(from: &str, text: String, delivery: Delivery) -> Self {
        let metadata = Some(message::origin(from));
        Self {
            id: None,
            text,
            metadata,
            delivery: Some(delivery),
            resume: None,
            files: None,
            agents: None,
            skills: None,
        }
    }
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "Prompt.AgentAttachment")]
pub struct MentionedAgent {
    name: String,
    mention: Option<Mention>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename = "PromptInput.SkillAttachment")]
pub struct NamedSkill {
    id: String,
    mention: Option<Mention>,
}

/// What comes along with a text.
#[derive(Debug, Default)]
pub struct Extras {
    pub files: Vec<Named>,
    pub agents: Vec<MentionedAgent>,
    pub skills: Vec<NamedSkill>,
}

impl Engine {
    /// Puts a message into the inbox and wakes the agent. Sending the same ID twice does nothing the second time.
    pub async fn send(self: &Arc<Self>, session: &str, send: Send) -> Result<Waiting> {
        let log = self.log(session).await?;
        let id = send.id.map(|id| id.0).unwrap_or_else(|| id::ascending("msg"));
        let (owner, wanted) = (log.session.clone(), id.clone());
        if let Some(known) = self.db.read(move |db| known(db, &owner, &wanted, "user", "Prompt message")).await? {
            return Ok(known);
        }
        let extras = Extras {
            files: send.files.unwrap_or_default(),
            agents: send.agents.unwrap_or_default(),
            skills: send.skills.unwrap_or_default(),
        };
        let message = self.compose(&log, send.text, send.metadata, extras).await?;
        let wake = send.resume != Some(false);
        self.enqueue(log, id, message, send.delivery.unwrap_or(Delivery::Steer), wake).await
    }

    pub(super) async fn enqueue(
        self: &Arc<Self>,
        log: Log,
        id: String,
        message: User,
        delivery: Delivery,
        wake: bool,
    ) -> Result<Waiting> {
        let session = log.session.to_string();
        let item = Item { kind: "user".to_owned(), payload: to_value(message)?, delivery };
        let _turn = self.rewinding.lock(session.clone()).await;
        pause::at("send", &session).await;
        let waiting = self.db.write(move |write| {
            if let Some(known) = known(write, &log.session, &id, "user", "Prompt message")? {
                return Ok(known);
            }
            // Whoever goes on from an earlier message does not want back what came after it.
            rewind::commit(write, &log)?;
            log.record(write, Change::Enqueued { id: id.clone(), item })?;
            if wake {
                ring(write, &log.session)?;
            }
            inbox::find(write, &id)?.ok_or_else(|| anyhow::anyhow!("the message is gone").into())
        });
        waiting.await
    }

    /// Reads everything that comes along, so that later changes to it do not matter.
    pub(super) async fn compose(
        &self,
        log: &Log,
        text: String,
        metadata: Option<Metadata>,
        extras: Extras,
    ) -> Result<User> {
        let files = attachment::read_all(extras.files).await?;
        let agents = extras.agents.iter().map(to_value).collect::<Result<_, _>>()?;
        let mut skills = vec![];
        if !extras.skills.is_empty() {
            let here = &log.location.directory;
            let known = skill::all(&self.config.entries(here).await?, &self.paths, Path::new(here));
            let mut seen = HashSet::new();
            for NamedSkill { id, mention } in extras.skills {
                let skill = known.get(&id).ok_or_else(|| no_skill(&id))?;
                let text = seen.insert(id.clone()).then(|| skill.content());
                skills.push(UsedSkill { id, name: skill.name.clone(), text, mention });
            }
        }
        Ok(User { text, files, agents, skills, metadata })
    }

    pub async fn withdraw(&self, session: &str, id: String) -> Result<()> {
        let log = self.log(session).await?;
        self.db
            .write(move |write| match inbox::find(write, &id)? {
                Some(waiting) if *waiting.session == *log.session => log.record(write, Change::Cancelled { id }),
                _ => Ok(()),
            })
            .await
    }

    pub async fn redeliver(self: &Arc<Self>, session: &str, id: String, delivery: Delivery) -> Result<()> {
        let log = self.log(session).await?;
        self.db
            .write(move |write| match inbox::find(write, &id)? {
                Some(waiting) if *waiting.session == *log.session => {
                    if waiting.item.delivery == delivery {
                        return Ok(());
                    }
                    log.record(write, Change::DeliveryChanged { id, delivery })?;
                    if delivery == Delivery::Steer {
                        ring(write, &log.session)?;
                    }
                    Ok(())
                }
                _ => {
                    let name = if delivery == Delivery::Steer { "steer" } else { "queue" };
                    let message = format!("Pending input cannot change to {name}: {id}");
                    Err(Error::Conflict { message, resource: id })
                }
            })
            .await
    }
}

fn no_skill(id: &str) -> Error {
    Error::Field { message: format!("Skill not found: {id}"), field: "skills" }
}

/// Something of this kind with this ID that waits or is part of the conversation already. `title` is what an error
/// calls it.
pub(super) fn known(db: &Connection, session: &str, id: &str, kind: &str, title: &str) -> Result<Option<Waiting>> {
    let conflict = || Error::Conflict {
        message: format!("{title} ID conflicts with an existing durable record: {id}"),
        resource: id.to_owned(),
    };
    if let Some(waiting) = inbox::find(db, id)? {
        return match waiting.session == session && waiting.item.kind == kind {
            true => Ok(Some(waiting)),
            false => Err(conflict()),
        };
    }
    match message::delivered(db, id)? {
        // A summary does not remember how it was asked for.
        Some(waiting) if waiting.session == session && waiting.item.kind == kind && kind != inbox::COMPACTION => {
            Ok(Some(waiting))
        }
        Some(_) => Err(conflict()),
        None => Ok(None),
    }
}
