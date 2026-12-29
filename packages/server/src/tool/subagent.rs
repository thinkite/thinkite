//! Lets the agent hand work to another agent.

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Call, Failure, Output, Tool, fields};
use crate::agent;
use crate::config::settings::Mode;
use crate::job::Job;
use crate::permission::Wish;
use crate::project::Location;
use crate::session::message::User;
use crate::session::{AgentId, Model, New, SessionId};

/// How deep subagents may start subagents of their own, unless the settings say otherwise.
const DEPTH: u64 = 2;

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    agent: String,
    description: String,
    prompt: String,
    model: Option<String>,
    #[serde(rename = "sessionID")]
    session: Option<SessionId>,
}

pub struct Subagent;

#[async_trait]
impl Tool for Subagent {
    fn name(&self) -> &'static str {
        "subagent"
    }

    async fn run(&self, call: &Call<'_>, mut input: Value) -> Result<Output, Failure> {
        if let Some(fields) = input.as_object_mut() {
            // Some models fill in every field.
            fields.retain(|name, value| !(matches!(&**name, "model" | "sessionID") && *value == ""));
        }
        let Input { agent, description, prompt, model, session } = call.arguments(self.name(), input)?;
        let (turn, engine) = (call.turn, &call.turn.engine);
        let parent = &turn.session;
        if let Some(limit) = depth_reached(call).await {
            return Err(Failure::new(format!(
                "Subagent depth limit reached ({limit}). Increase \"experimental.subagent_depth\" to allow nested \
                 subagents."
            )));
        }
        let agents = agent::all(&turn.entries, &engine.paths.home);
        let agent = agents.get(&agent).ok_or_else(|| Failure::new(format!("Unknown agent: {agent}")))?;
        if agent.mode == Mode::Primary {
            return Err(Failure::new(format!("Agent {} cannot run as a subagent", agent.id)));
        }
        let resources = vec![agent.id.clone()];
        call.ask(Wish { action: "subagent", save: resources.clone(), resources, metadata: None }).await?;

        let known = match session {
            Some(SessionId(id)) => {
                let found = engine.sessions.get(&id).await;
                Some(found.map_err(|_| Failure::new(format!("Subagent session not found: {id}")))?)
            }
            None => None,
        };
        if let Some(known) = known.as_ref().filter(|known| known.parent.as_ref() != Some(&parent.id)) {
            return Err(Failure::new(format!("Session {} is not a child of the current session", known.id)));
        }
        let wanted = match model {
            Some(name) => Some(turn.catalog.named(&name).map_err(Failure::new)?),
            None => None,
        };
        let here = Some(turn.log.location.clone());
        let (child, prompt) = match known {
            Some(known) => {
                let other = known.agent != Some(AgentId(agent.id.clone()));
                if other {
                    engine.sessions.select_agent(known.id.clone(), AgentId(agent.id.clone()), here.clone()).await?;
                }
                if let Some(model) = wanted.or_else(|| agent.model.clone().filter(|_| other)) {
                    engine.sessions.select_model(known.id.clone(), model, here.clone()).await?;
                }
                (known, prompt)
            }
            None => {
                // Thinking that is kept between messages belongs to one conversation.
                let same = |model: Model| match model.variant.as_deref() {
                    Some("persistent") => Model { variant: None, ..model },
                    _ => model,
                };
                let model = wanted.or_else(|| agent.model.clone()).or_else(|| parent.model.clone().map(same));
                let new = New::child(&parent.id, description.clone(), agent.id.clone(), model);
                let child = engine.sessions.create(new, Location::new(turn.here())).await?;
                (child, format!("You are a subagent spawned by another session.\n{prompt}"))
            }
        };
        let metadata = fields(json!({"sessionID": child.id, "status": "running"}));
        call.progress(metadata.clone()).await?;
        let message = User { text: prompt, ..User::default() };
        engine.assign(Job::subagent(&parent.id, &child.id, &agent.name, &description), message).await?;
        let text = format!(
            "The subagent is working in the background (sessionID: {}). You will receive a <background-result \
             kind=\"subagent\"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, \
             proactively check on its progress, or duplicate this subagent's work.\nWork on non-overlapping tasks, or \
             briefly tell the user what you launched and end your response.\nTo send it follow-ups or change its \
             instructions while it runs, call subagent again with this sessionID.",
            child.id
        );
        let value = || json!({"sessionID": child.id, "status": "running", "output": text});
        let output = Output { metadata, ..Output::text(text.clone()) };
        Ok(output.giving(call, value))
    }
}

/// The limit, if this session is so deep that it may not start another.
pub(super) async fn depth_reached(call: &Call<'_>) -> Option<u64> {
    let limit = call.turn.experimental("subagent_depth").and_then(Value::as_u64).unwrap_or(DEPTH);
    let mut parent = call.turn.session.parent.clone();
    for _ in 0..limit {
        parent = call.turn.engine.sessions.get(&parent?).await.ok()?.parent;
    }
    Some(limit)
}
