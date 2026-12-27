//! Agents that are described in Markdown files.

use std::path::{Path, PathBuf};

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use walkdir::WalkDir;

use crate::config::settings::{Agent, Mode, ModelChoice};
use crate::markdown;
use crate::session::{Effect, Rule};

const IGNORED: [&str; 4] = ["node_modules", ".git", ".venv", "__pycache__"];

/// What opencode 2 knows. A file with something else is written for opencode 1, unless it has one of `NEW`.
const KNOWN: [&str; 12] = [
    "name",
    "variant",
    "model",
    "request",
    "system",
    "description",
    "mode",
    "hidden",
    "color",
    "steps",
    "disabled",
    "permissions",
];
const NEW: [&str; 4] = ["permissions", "request", "system", "disabled"];

/// Where the files are in a folder with settings: those of all agents, and those that only the user can choose.
const PLACES: [&str; 2] = ["agent", "agents"];
const PRIMARY: [&str; 2] = ["mode", "modes"];
pub const FOLDERS: [&str; 4] = [PLACES[0], PLACES[1], PRIMARY[0], PRIMARY[1]];

/// The agents in a folder with settings, by name.
pub fn all(folder: &Path) -> Vec<(String, Agent)> {
    let place = |names: [&str; 2], depth: usize, primary: bool| {
        let mut files: Vec<_> = names.iter().flat_map(|name| markdown_files(&folder.join(name), depth)).collect();
        files.sort();
        files.into_iter().filter_map(move |(file, name)| {
            let content = std::fs::read_to_string(&file).ok().filter(|content| !content.is_empty())?;
            let read = read(&content, name);
            if read.is_none() {
                tracing::warn!(file = %file.display(), "left out an agent whose settings do not fit");
            }
            let (name, agent) = read?;
            Some((name, if primary { Agent { mode: Some(Mode::Primary), ..agent } } else { agent }))
        })
    };
    place(PLACES, usize::MAX, false).chain(place(PRIMARY, 1, true)).collect()
}

/// Each file with its name inside of `place`, without the ending.
fn markdown_files(place: &Path, depth: usize) -> Vec<(PathBuf, String)> {
    let kept = |entry: &walkdir::DirEntry| !IGNORED.iter().any(|name| entry.file_name() == *name);
    let walk = WalkDir::new(place).follow_links(true).max_depth(depth).into_iter().filter_entry(kept).flatten();
    let files = walk.filter(|entry| entry.file_type().is_file()).map(walkdir::DirEntry::into_path);
    let named = |file: PathBuf| {
        let name = file.strip_prefix(place).ok()?.to_string_lossy().strip_suffix(".md")?.to_owned();
        Some((file, name))
    };
    files.filter_map(named).collect()
}

fn read(content: &str, name: String) -> Option<(String, Agent)> {
    let (head, text) = markdown::parse::<Map<String, Value>>(content)?;
    let name = head.get("name").and_then(Value::as_str).map_or(name, str::to_owned);
    let text = text.trim().to_owned();
    let strange: Vec<_> = head.keys().filter(|key| !KNOWN.contains(&key.as_str())).collect();
    let is_old = !strange.is_empty() && !NEW.iter().any(|key| head.contains_key(*key));
    if is_old {
        return Some((name, Old::deserialize(Value::Object(head)).ok()?.renew(text)));
    }
    if !strange.is_empty() {
        tracing::warn!(agent = name, ?strange, "an agent has settings that nobody knows");
    }
    let variant = head.get("variant").and_then(Value::as_str).map(str::to_owned);
    let mut agent = Agent::deserialize(Value::Object(head)).ok()?;
    add_variant(&mut agent.model, variant);
    Some((name, Agent { system: Some(text), ..agent }))
}

fn add_variant(model: &mut Option<ModelChoice>, variant: Option<String>) {
    let fits = |variant: &String| !variant.is_empty() && !variant.contains('#');
    if let Some(model) = model {
        model.variant = model.variant.take().or(variant.filter(fits));
    }
}

/// An agent the way opencode 1 wrote it. It is still understood, because otherwise an agent that may do little there
/// could do everything here.
#[derive(Deserialize)]
struct Old {
    model: Option<ModelChoice>,
    variant: Option<String>,
    #[serde(default)]
    tools: IndexMap<String, bool>,
    disable: Option<bool>,
    description: Option<String>,
    mode: Option<Mode>,
    hidden: Option<bool>,
    #[serde(default)]
    options: Map<String, Value>,
    color: Option<String>,
    steps: Option<std::num::NonZeroU32>,
    #[serde(rename = "maxSteps")]
    max_steps: Option<std::num::NonZeroU32>,
    permission: Option<OldRules>,
    #[serde(flatten)]
    rest: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OldRules {
    All(Effect),
    Each(IndexMap<String, OldRule>),
}

#[derive(Deserialize)]
#[serde(untagged)]
enum OldRule {
    All(Effect),
    Each(IndexMap<String, Effect>),
}

impl Old {
    fn renew(self, text: String) -> Agent {
        let mut rules: IndexMap<String, OldRule> = IndexMap::new();
        for (tool, may) in self.tools {
            let tool = if ["write", "patch"].contains(&tool.as_str()) { "edit".to_owned() } else { tool };
            rules.insert(tool, OldRule::All(if may { Effect::Allow } else { Effect::Deny }));
        }
        match self.permission {
            Some(OldRules::All(effect)) => drop(rules.insert("*".to_owned(), OldRule::All(effect))),
            Some(OldRules::Each(own)) => rules.extend(own),
            None => {}
        }
        let rules = rules.into_iter().flat_map(|(action, rule)| {
            let action = match action.as_str() {
                "write" | "patch" | "apply_patch" => "edit".to_owned(),
                "task" => "subagent".to_owned(),
                "bash" => "shell".to_owned(),
                _ => action,
            };
            let each = match rule {
                OldRule::All(effect) => IndexMap::from([("*".to_owned(), effect)]),
                OldRule::Each(each) => each,
            };
            each.into_iter().map(move |(resource, effect)| Rule { action: action.clone(), resource, effect })
        });
        let permissions = Some(rules.collect::<Vec<_>>()).filter(|rules| !rules.is_empty());

        // Everything else was meant for the model.
        let known = |key: &String| !["name", "prompt"].contains(&key.as_str());
        let mut body = self.options;
        body.extend(self.rest.into_iter().filter(|(key, _)| known(key)));
        let request = (!body.is_empty()).then(|| serde_json::from_value(json!({"body": body})).ok()).flatten();
        let mut model = self.model;
        add_variant(&mut model, self.variant);
        Agent {
            model,
            request,
            system: Some(text),
            description: self.description,
            mode: self.mode,
            hidden: self.hidden,
            color: self.color.map(|color| if color.starts_with('#') { color } else { "#aaaaaa".to_owned() }),
            steps: self.steps.or(self.max_steps),
            disabled: self.disable,
            permissions,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(agent: &Agent) -> Vec<String> {
        let rules = agent.permissions.iter().flatten();
        rules.map(|rule| format!("{} {} {:?}", rule.action, rule.resource, rule.effect)).collect()
    }

    #[test]
    fn new_and_old_files() {
        let new = "---\ndescription: Reads\nmodel: a/b\nvariant: high\npermissions:\n  - {action: edit, resource: \
                   '*', effect: deny}\n---\n\nOnly read.\n";
        let (name, agent) = read(new, "team/reader".to_owned()).unwrap();
        assert_eq!((name.as_str(), agent.system.as_deref()), ("team/reader", Some("Only read.")));
        assert_eq!(agent.model.as_ref().unwrap().variant.as_deref(), Some("high"));
        assert_eq!(rules(&agent), ["edit * Deny"]);

        let old = "---\nname: helper\ntemperature: 0.2\ntools:\n  write: false\n  webfetch: true\npermission:\n  \
                   bash:\n    '*': ask\n    git status: allow\n  task: deny\nmaxSteps: 4\n---\nHelp.";
        let (name, agent) = read(old, "x".to_owned()).unwrap();
        assert_eq!((name.as_str(), agent.steps.map(u32::from)), ("helper", Some(4)));
        let expected = ["edit * Deny", "webfetch * Allow", "shell * Ask", "shell git status Allow", "subagent * Deny"];
        assert_eq!(rules(&agent), expected);
        assert_eq!(json!(agent.request)["body"], json!({"temperature": 0.2}));

        // Better no agent than one that may do more than its author wanted.
        assert!(read("---\npermission:\n  bash: sometimes\n---\nHelp.", "x".to_owned()).is_none());
    }
}
