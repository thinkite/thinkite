//! Lets the agent find other sessions, write to them and start new ones, from a script.

use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{Kind, Target};
use super::{Call, Failure, Output, subagent};
use crate::agent;
use crate::config::settings::Mode;
use crate::permission::Wish;
use crate::project::Location;
use crate::run::Send;
use crate::session::inbox::Delivery;

use crate::session::{Filter, New, Paging, SessionId};

const CREATE: &str = "harness_create_session";
const PROMPT: &str = "harness_prompt_session";
const LIST: &str = "harness_list_sessions";

/// How many sessions are listed.
const LISTED: i64 = 50;

/// What an agent can do with other sessions.
#[derive(Debug, Clone, Copy)]
pub enum Act {
    List,
    Create,
    Prompt,
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct List {
    title: Option<String>,
    #[serde(default, rename = "allProjects")]
    all_projects: bool,
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Create {
    title: Option<String>,
    directory: Option<String>,
    agent: Option<String>,
    model: Option<String>,
    prompt: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Prompt {
    #[serde(rename = "sessionID")]
    session: SessionId,
    text: String,
    #[serde(default)]
    queue: bool,
}

impl Act {
    pub fn name(self) -> &'static str {
        match self {
            Self::List => LIST,
            Self::Create => CREATE,
            Self::Prompt => PROMPT,
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::List => {
                "List the user's other sessions with their IDs, the last used first and at most 50. Subagents and \
                 archived sessions are left out."
            }
            Self::Create => {
                "Create an independent session in an existing directory, only when the user explicitly asks for one. Use \
                 the subagent tool for ordinary delegation: subagents return their results to you, independent sessions \
                 do not."
            }
            Self::Prompt => {
                "Send an instruction to another independent session, immediately or queued. Use only when the user asks \
                 for it, or when a workflow across sessions that the user asked for needs it."
            }
        }
    }

    pub fn schema(self) -> Value {
        let text = |description: &str| json!({"type": "string", "description": description});
        match self {
            Self::List => json!({
                "type": "object",
                "properties": {
                    "title": text("Only sessions with this in their title, in upper or lower case."),
                    "allProjects": {"type": "boolean", "description": "Not only those of this project."},
                },
                "additionalProperties": false,
            }),
            Self::Create => json!({
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "directory": text(
                        "Existing directory for the new session, absolute or relative to this session's. Supports ~. \
                         Defaults to this session's.",
                    ),
                    "agent": {"type": "string"},
                    "model": text(
                        "\"providerID/modelID\" or \"providerID/modelID#variant\". Defaults to this session's.",
                    ),
                    "prompt": text("The first message of the new session. Without one it waits for the user."),
                },
                "additionalProperties": false,
            }),
            Self::Prompt => json!({
                "type": "object",
                "properties": {
                    "sessionID": {"type": "string"},
                    "text": {"type": "string"},
                    "queue": {"type": "boolean", "description": "Wait until the session's current work is done."},
                },
                "required": ["sessionID", "text"],
                "additionalProperties": false,
            }),
        }
    }

    pub fn output_schema(self) -> Value {
        let text = json!({"type": "string"});
        let (fields, required) = match self {
            Self::List => {
                let session = json!({
                    "type": "object",
                    "properties": {
                        "sessionID": text,
                        "title": text,
                        "directory": text,
                        "updated": {"type": "string", "description": "When it was last used."},
                    },
                    "required": ["sessionID", "directory", "updated"],
                });
                (json!({"sessions": {"type": "array", "items": session}}), json!(["sessions"]))
            }
            Self::Create => (json!({"sessionID": text, "directory": text}), json!(["sessionID", "directory"])),
            Self::Prompt => (json!({"delivered": {"type": "boolean"}}), json!(["delivered"])),
        };
        json!({"type": "object", "properties": fields, "required": required})
    }

    pub async fn run(self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        if let Some(limit) = subagent::depth_reached(call).await {
            return Err(Failure::new(format!(
                "Subagent depth limit reached ({limit}), so this session can't reach other sessions. Put the result in \
                 your final response instead."
            )));
        }
        match self {
            Self::List => list(call, call.arguments(LIST, input)?).await,
            Self::Create => create(call, call.arguments(CREATE, input)?).await,
            Self::Prompt => prompt(call, call.arguments(PROMPT, input)?).await,
        }
    }
}

async fn allowed(call: &Call<'_>, action: &'static str, resource: &str) -> Result<(), Failure> {
    let resources = vec![resource.to_owned()];
    call.ask(Wish { action, save: resources.clone(), resources, metadata: None }).await
}

async fn list(call: &Call<'_>, input: List) -> Result<Output, Failure> {
    let session = &call.turn.session;
    allowed(call, LIST, "*").await?;
    let project = (!input.all_projects).then(|| session.project.clone());
    // One more, because this session is among them.
    let found =
        call.turn.engine.sessions.list(Filter::in_view(project, input.title), Paging::first(LISTED + 1)).await?;
    let others = found.data.into_iter().filter(|other| other.id != session.id).take(LISTED as usize);
    let sessions: Vec<_> = others
        .map(|other| {
            let updated = jiff::Timestamp::from_millisecond(other.time.updated).unwrap_or_default().to_string();
            let mut entry = json!({"sessionID": other.id, "directory": other.location.directory, "updated": updated});
            if let Some(title) = other.title {
                entry["title"] = title.into();
            }
            entry
        })
        .collect();
    let output = json!({"sessions": sessions});
    Ok(Output::text(output.to_string()).giving(call, || output.clone()))
}

async fn create(call: &Call<'_>, input: Create) -> Result<Output, Failure> {
    let (turn, engine) = (call.turn, &call.turn.engine);
    // Some models fill in every field.
    let [title, directory, agent, model, prompt] =
        [input.title, input.directory, input.agent, input.model, input.prompt]
            .map(|field| field.filter(|field| !field.trim().is_empty()));
    let directory = Target::new(turn, directory.as_deref().unwrap_or("."), turn.here(), Kind::Folder).path;
    if !directory.is_dir() {
        return Err(Failure::new(format!("Directory does not exist: {}", directory.display())));
    }
    let agents = agent::all(&turn.entries, &engine.paths.home);
    let found = match &agent {
        Some(id) => agents.get(id).filter(|agent| !agent.hidden && agent.mode != Mode::Subagent),
        None => agent::default(&turn.entries, &agents),
    };
    let found = found
        .ok_or_else(|| Failure::new(format!("Agent {} can't run a session.", agent.as_deref().unwrap_or("default"))))?;
    let model = match model {
        Some(name) => Some(turn.catalog.named(&name).map_err(Failure::new)?),
        None => turn.session.model.clone(),
    };
    allowed(call, CREATE, &directory.to_string_lossy()).await?;
    // What this session may not do, the new one may not do either.
    let new = New::independent(title, found.id.clone(), model, turn.session.permissions.clone());
    let session = engine.sessions.create(new, Location::new(&directory)).await?;
    let (id, directory) = (session.id, session.location.directory);
    let mut text = format!("Created session {id} in {directory}.");
    if let Some(prompt) = prompt {
        engine.send(&id, Send::from_session(&turn.log.session, prompt, Delivery::Steer)).await?;
        text += " Its first message was delivered.";
    }
    Ok(Output::text(text).giving(call, || json!({"sessionID": id, "directory": directory})))
}

async fn prompt(call: &Call<'_>, input: Prompt) -> Result<Output, Failure> {
    let (turn, SessionId(id)) = (call.turn, input.session);
    turn.engine.sessions.get(&id).await?;
    allowed(call, PROMPT, &id).await?;
    let delivery = if input.queue { Delivery::Queue } else { Delivery::Steer };
    turn.engine.send(&id, Send::from_session(&turn.log.session, input.text, delivery)).await?;
    Ok(Output::text(format!("Message delivered to session {id}.")).giving(call, || json!({"delivered": true})))
}
