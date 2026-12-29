//! Lets the agent start sessions of their own and write to others, from a script.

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
use crate::session::{New, SessionId};

pub const CREATE: &str = "harness_create_session";
pub const PROMPT: &str = "harness_prompt_session";

/// What an agent can do with other sessions.
#[derive(Debug, Clone, Copy)]
pub enum Act {
    Create,
    Prompt,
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
            Self::Create => CREATE,
            Self::Prompt => PROMPT,
        }
    }

    pub fn description(self) -> &'static str {
        match self {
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
        let (fields, required) = match self {
            Self::Create => {
                let text = json!({"type": "string"});
                (json!({"sessionID": text, "directory": text}), json!(["sessionID", "directory"]))
            }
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
            Self::Create => create(call, call.arguments(CREATE, input)?).await,
            Self::Prompt => prompt(call, call.arguments(PROMPT, input)?).await,
        }
    }
}

async fn allowed(call: &Call<'_>, action: &'static str, resource: &str) -> Result<(), Failure> {
    let resources = vec![resource.to_owned()];
    call.ask(Wish { action, save: resources.clone(), resources, metadata: None }).await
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
