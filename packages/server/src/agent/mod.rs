//! The agents: what each may do and what the model is told about its role.

pub mod file;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use indexmap::IndexMap;
use serde_json::Value;

use crate::config::Entry;
use crate::config::settings::{self, Mode, Request};
use crate::permission::PATHS;
use crate::session::{Effect, Model, Rule};
pub use file::FOLDERS;

/// Used when neither the session nor the settings name one.
const DEFAULT: &str = "build";
/// The agent that only thinks and writes plans.
pub const PLAN: &str = "plan";

#[derive(Debug, Clone)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub mode: Mode,
    pub hidden: bool,
    pub color: Option<String>,
    /// Replaces the usual start of the system prompt.
    pub system: Option<String>,
    /// What the model is told when this agent takes over, and when another one does.
    pub notice: Option<Notice>,
    pub model: Option<Model>,
    /// How many times the model may be asked in one turn.
    pub steps: Option<u32>,
    pub permissions: Arc<[Rule]>,
    pub request: Request,
}

impl Agent {
    /// The agent the way clients see it.
    pub fn shown(&self) -> Value {
        #[serde_with::skip_serializing_none]
        #[derive(serde::Serialize)]
        struct Shown<'a> {
            id: &'a str,
            name: &'a str,
            request: Value,
            system: Option<&'a str>,
            instructions: Option<Value>,
            description: Option<&'a str>,
            mode: Mode,
            hidden: bool,
            color: Option<&'a str>,
            model: Option<&'a Model>,
            steps: Option<u32>,
            permissions: &'a [Rule],
        }
        let shown = Shown {
            id: &self.id,
            name: &self.name,
            request: serde_json::json!({
                "settings": {},
                "headers": self.request.headers.clone().unwrap_or_default(),
                "body": self.request.body.clone().unwrap_or_default(),
            }),
            system: self.system.as_deref(),
            instructions: self
                .notice
                .as_ref()
                .map(|notice| serde_json::json!({"selected": notice.selected, "unselected": notice.unselected})),
            description: self.description.as_deref(),
            mode: self.mode,
            hidden: self.hidden,
            color: self.color.as_deref(),
            model: self.model.as_ref(),
            steps: self.steps,
            permissions: &self.permissions,
        };
        serde_json::to_value(shown).unwrap_or_default()
    }
}

#[derive(Debug, Clone)]
pub struct Notice {
    pub selected: String,
    pub unselected: String,
}

fn rule(action: &str, resource: impl Into<String>, effect: Effect) -> Rule {
    Rule { action: action.to_owned(), resource: resource.into(), effect }
}

/// Everything is allowed but reading files that usually hold secrets.
fn everything() -> Vec<Rule> {
    let mut rules = vec![rule("*", "*", Effect::Allow)];
    rules.extend(secrets());
    rules
}

fn secrets() -> [Rule; 3] {
    [
        rule("read", "*.env", Effect::Ask),
        rule("read", "*.env.*", Effect::Ask),
        rule("read", "*.env.example", Effect::Allow),
    ]
}

/// Where the plan agent may write.
pub fn plans(home: &Path) -> PathBuf {
    home.join(".thinkite/plan")
}

/// All agents that come with the server, and how the settings change them.
pub fn all(entries: &[Entry], home: &Path) -> IndexMap<String, Agent> {
    let plans = plans(home);
    let read_only = {
        let allowed = ["shell", "grep", "glob", "webfetch", "websearch", "read"];
        let mut rules = vec![rule("*", "*", Effect::Deny)];
        rules.extend(allowed.map(|action| rule(action, "*", Effect::Allow)));
        rules.extend(secrets());
        rules.extend([rule("subagent", "*", Effect::Deny), rule("external_directory", "*", Effect::Allow)]);
        rules
    };
    let nothing = vec![rule("*", "*", Effect::Deny)];
    let question = |effect| rule("question", "*", effect);
    let make = |id: &str, name: &str, mode, description: Option<&str>, system: Option<&str>, rules: Vec<Rule>| Agent {
        id: id.to_owned(),
        name: name.to_owned(),
        description: description.map(str::to_owned),
        mode,
        hidden: false,
        color: None,
        system: system.map(|system| system.trim_end().to_owned()),
        notice: None,
        model: None,
        steps: None,
        permissions: everything().into_iter().chain(rules).collect(),
        request: Request { headers: None, body: None },
    };
    let hidden = |id: &str, name: &str, system: Option<&str>, rules| Agent {
        hidden: true,
        ..make(id, name, Mode::Primary, None, system, rules)
    };
    let plan_rules = vec![
        question(Effect::Allow),
        rule("edit", "*", Effect::Deny),
        rule("edit", format!("{}/*", plans.display()), Effect::Allow),
    ];
    let mut agents: IndexMap<String, Agent> = [
        make(
            "build",
            "Build",
            Mode::Primary,
            Some("The default agent. Executes tools based on configured permissions."),
            None,
            vec![question(Effect::Allow)],
        ),
        make(
            "general",
            "General",
            Mode::Subagent,
            Some(
                "General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent \
                 to execute multiple units of work in parallel.",
            ),
            None,
            vec![question(Effect::Deny)],
        ),
        make(
            "explore",
            "Explore",
            Mode::Subagent,
            Some(
                "Read-only search agent for broad searches, when an answer means looking across many files, \
                 directories, or naming conventions and you only need the conclusion, not the file contents. It works \
                 from excerpts rather than whole files, so it finds code but doesn't review or audit it.",
            ),
            Some(include_str!("prompt/explore.txt")),
            read_only,
        ),
        hidden("compaction", "Compaction", None, vec![]),
        hidden("title", "Title", Some(include_str!("prompt/title.txt")), nothing.clone()),
        hidden("summary", "Summary", Some(include_str!("prompt/summary.txt")), nothing),
        Agent {
            notice: Some(Notice {
                selected: include_str!("prompt/plan.txt").trim_end().replace("${FOLDER}", &plans.to_string_lossy()),
                unselected: include_str!("prompt/plan-end.txt").trim_end().to_owned(),
            }),
            ..make(
                PLAN,
                "Plan",
                Mode::Primary,
                Some("Read-only agent for exploring the codebase and planning work before implementation."),
                None,
                plan_rules,
            )
        },
    ]
    .into_iter()
    .map(|agent| (agent.id.clone(), agent))
    .collect();

    let documents = || {
        entries.iter().filter_map(|entry| match entry {
            Entry::Document { info, .. } => Some(info),
            Entry::Directory { .. } => None,
        })
    };
    let general: Vec<Rule> = documents().flat_map(|info| info.permissions.iter().flatten().cloned()).collect();
    let changes: Vec<(String, settings::Agent)> = entries
        .iter()
        .flat_map(|entry| match entry {
            Entry::Document { info, .. } => {
                info.agents.iter().flatten().map(|(id, agent)| (id.clone(), agent.clone())).collect()
            }
            Entry::Directory { path } => file::all(path),
        })
        .collect();
    let own = |agent: &settings::Agent| agent.permissions.clone().unwrap_or_default();
    let general: Vec<Rule> = general.into_iter().map(|rule| at_home(rule, home)).collect();
    for agent in agents.values_mut() {
        agent.permissions = agent.permissions.iter().chain(&general).cloned().collect();
    }
    for (id, change) in &changes {
        if change.disabled == Some(true) {
            agents.shift_remove(id);
            continue;
        }
        let new = || make(id, id, Mode::Primary, None, None, general.clone());
        let agent = agents.entry(id.clone()).or_insert_with(new);
        if let Some(choice) = &change.model {
            let (id, provider) = (choice.model.clone(), choice.provider.clone());
            agent.model = Some(Model { id, provider, variant: choice.variant.clone() });
        }
        agent.system = change.system.clone().or(agent.system.take());
        agent.description = change.description.clone().or(agent.description.take());
        agent.mode = change.mode.unwrap_or(agent.mode);
        agent.color = change.color.clone().or(agent.color.take());
        agent.hidden = change.hidden.unwrap_or(agent.hidden);
        agent.steps = change.steps.map(u32::from).or(agent.steps);
        if let Some(request) = &change.request {
            let Request { headers, body } = &mut agent.request;
            headers.get_or_insert_default().extend(request.headers.clone().unwrap_or_default());
            body.get_or_insert_default().extend(request.body.clone().unwrap_or_default());
        }
        let rules = own(change).into_iter().map(|rule| at_home(rule, home));
        agent.permissions = agent.permissions.iter().cloned().chain(rules).collect();
    }
    // The one that is used if nobody chooses comes first.
    if let Some(index) = default(entries, &agents).and_then(|agent| agents.get_index_of(&agent.id)) {
        agents.move_index(index, 0);
    }
    agents
}

/// Rules about paths may name the home folder as `~` or `$HOME`. In a command that is only text.
fn at_home(rule: Rule, home: &Path) -> Rule {
    let rest = rule.resource.strip_prefix('~').or_else(|| rule.resource.strip_prefix("$HOME"));
    let resource = match rest.filter(|_| PATHS.contains(&&*rule.action)) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", home.display()),
        _ => rule.resource,
    };
    Rule { resource, ..rule }
}

/// The agent the user means who names none.
pub fn default<'a>(entries: &[Entry], agents: &'a IndexMap<String, Agent>) -> Option<&'a Agent> {
    let wanted = entries.iter().rev().find_map(|entry| match entry {
        Entry::Document { info, .. } => info.default_agent.as_deref(),
        Entry::Directory { .. } => None,
    });
    let selectable = |agent: &&Agent| agent.mode != Mode::Subagent && !agent.hidden;
    let named = |id: &str| agents.get(id).filter(selectable);
    wanted.and_then(named).or_else(|| named(DEFAULT)).or_else(|| agents.values().find(selectable))
}

/// Extra fields for the body of every request of this agent.
pub fn body(agent: &Agent) -> Option<Value> {
    agent.request.body.clone().filter(|body| !body.is_empty()).map(Value::Object)
}
