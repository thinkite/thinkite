//! What the model is told before the conversation: the rules of the project, the date, the folder it works in.
//!
//! The system prompt keeps the first version of each part, so that the provider can reuse what it has read. Whatever
//! changes later is told in the conversation.

use std::collections::BTreeMap;

use indexmap::IndexMap;
use rusqlite::{Connection, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::guides::{self, Guide};
use super::{Log, Turn};
use crate::db::Write;
use crate::error::Result;
use crate::mcp;
use crate::permission::{judge, never};
use crate::session::instruction::{self, Hashes, State};
use crate::session::message::{self, Message};
use crate::session::{Change, Effect};
use crate::tool::mcp::{LIST, READ};
use crate::{skill, sort};

const CODE_MODE: &str = "core/codemode";
const SERVERS: &str = "core/mcp-guidance";
const SKILLS: &str = "core/skill-guidance";
const FILES: &str = "core/instructions";
const DATE: &str = "core/date";
const ENVIRONMENT: &str = "core/environment";
const TEMPORARY: &str = "core/temp-dir";
const AGENT: &str = "core/agent";
/// In the order they are told.
const ORDER: [&str; 8] = [CODE_MODE, SERVERS, SKILLS, FILES, DATE, ENVIRONMENT, TEMPORARY, AGENT];
/// What a client adds to a session comes last.
const ADDED: &str = "api/";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Skill {
    id: String,
    name: String,
    description: String,
}

/// What a tool server says about its tools.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Server {
    server: String,
    instructions: String,
    /// False if the tools can be called without a script.
    #[serde(skip_serializing_if = "Option::is_none")]
    codemode: Option<bool>,
}

/// Something in a list that is told one by one.
trait Listed: PartialEq {
    fn key(&self) -> &str;

    /// The lines about it.
    fn entry(&self) -> String;
}

impl Listed for Skill {
    fn key(&self) -> &str {
        &self.id
    }

    fn entry(&self) -> String {
        let Skill { id, name, description } = self;
        format!(
            "  <skill>\n    <id>{id}</id>\n    <name>{name}</name>\n    <description>{description}</description>\n  \
             </skill>\n"
        )
    }
}

impl Listed for Server {
    fn key(&self) -> &str {
        &self.server
    }

    fn entry(&self) -> String {
        let place = Value::from(mcp::clean(&self.server));
        let how = match self.codemode {
            Some(false) => String::new(),
            _ => format!("    Use tools from this server through `execute` under `tools[{place}]`.\n"),
        };
        let lines: String = self.instructions.split('\n').map(|line| format!("    {line}\n")).collect();
        format!("  <server name=\"{}\">\n{how}{lines}  </server>\n", self.server)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Role {
    id: String,
    active: String,
    inactive: String,
    changed: String,
}

pub type Parts = IndexMap<String, Value>;

/// Every part as it is right now.
pub async fn read(turn: &Turn) -> Result<Parts> {
    let mut parts = Parts::new();
    let scripted = turn.offered.iter().filter(|tool| !tool.direct);
    let mut spaces: BTreeMap<_, _> = scripted.map(|tool| (tool.namespace(), String::new())).collect();
    if ![LIST, READ].iter().all(|name| never(&turn.rules, name)) {
        spaces.insert("thinkite".to_owned(), " // Tools for reading MCP resources.".to_owned());
    }
    let block = |(name, about)| json!({"_tag": "namespace", "path": [name], "text": format!("- {name}{about}")});
    let header = include_str!("../agent/prompt/codemode.txt").trim_end();
    let blocks: Vec<_> = spaces.into_iter().map(block).collect();
    parts.insert(CODE_MODE.to_owned(), json!({"header": header, "blocks": blocks}));
    let servers = turn.place.instructions().into_iter().filter_map(|(server, instructions)| {
        let mut own = turn.offered.iter().filter(|tool| tool.server == server).peekable();
        own.peek()?;
        let codemode = own.all(|tool| tool.direct).then_some(false);
        Some(Server { server, instructions, codemode })
    });
    let servers: Vec<_> = servers.collect();
    if !servers.is_empty() {
        parts.insert(SERVERS.to_owned(), serde_json::to_value(servers)?);
    }
    let skills = skill::all(&turn.entries, &turn.engine.paths, turn.here()).into_values();
    let offered = |skill: skill::Skill| {
        let allowed = judge(&turn.rules, &[], "skill", std::slice::from_ref(&skill.id)) != Effect::Deny;
        let description = skill.description.clone().filter(|_| skill.is_offered() && allowed)?;
        Some(Skill { id: skill.id, name: skill.name, description })
    };
    let mut skills: Vec<_> = skills.filter_map(offered).collect();
    skills.sort_by(|a, b| sort::by_name(&a.id, &b.id));
    if !skills.is_empty() {
        parts.insert(SKILLS.to_owned(), serde_json::to_value(skills)?);
    }
    let files = guides::all(turn).await;
    if !files.is_empty() {
        parts.insert(FILES.to_owned(), serde_json::to_value(files)?);
    }
    parts.insert(DATE.to_owned(), chrono::Local::now().format("%a %b %d %Y").to_string().into());
    let git = if turn.repository.is_some() { "yes" } else { "no" };
    let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let environment = format!(
        "<env>\n  Working directory: {}\n  Workspace root folder: {}\n  Is directory a git repo: {git}\n  Platform: \
         {platform}\n</env>",
        turn.log.location.directory,
        turn.project.directory.display(),
    );
    parts.insert(ENVIRONMENT.to_owned(), environment.into());
    parts.insert(TEMPORARY.to_owned(), turn.engine.paths.tmp.to_string_lossy().into());
    if let Some(notice) = &turn.agent.notice {
        let role = Role {
            id: turn.agent.id.clone(),
            active: notice.selected.clone(),
            inactive: notice.unselected.clone(),
            changed: notice.selected.clone(),
        };
        parts.insert(AGENT.to_owned(), serde_json::to_value(role)?);
    }
    Ok(parts)
}

fn list(files: &[Guide]) -> String {
    let one = |file: &Guide| format!("Instructions from: {}\n{}", file.path, file.content);
    files.iter().map(one).collect::<Vec<_>>().join("\n\n")
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// How a part reads in the system prompt.
fn initial(key: &str, value: &Value) -> Result<String> {
    if let Some(name) = key.strip_prefix(ADDED) {
        let value = match value.as_str() {
            Some(text) => text.to_owned(),
            None => serde_json::to_string_pretty(value)?,
        };
        return Ok(format!("<context key=\"{name}\">\n{value}\n</context>"));
    }
    Ok(match key {
        CODE_MODE => {
            let blocks: Vec<_> = blocks(value).iter().map(|block| text(&block["text"])).collect();
            format!(
                "{}\n\n## Namespaces\n\nA namespace is not a tool. Call `search({{ namespace }})` to find its \
                 tools.\n{}",
                text(&value["header"]),
                blocks.join("\n"),
            )
        }
        SERVERS => {
            let servers: Vec<Server> = serde_json::from_value(value.clone())?;
            format!("<mcp_instructions>\n{}</mcp_instructions>", entries(&servers))
        }
        SKILLS => {
            let skills: Vec<Skill> = serde_json::from_value(value.clone())?;
            format!(
                "{}\n<available_skills>\n{}</available_skills>",
                include_str!("../agent/prompt/skills.txt").trim_end(),
                entries(&skills),
            )
        }
        FILES => list(&serde_json::from_value::<Vec<Guide>>(value.clone())?),
        DATE => format!("Today's date: {}", text(value)),
        ENVIRONMENT => {
            format!("Here is some useful information about the environment you are running in:\n{}", text(value))
        }
        TEMPORARY => format!(
            "Prefer {} over generic system temporary directories such as /tmp; it is pre-created and approved for \
             external access.",
            text(value)
        ),
        AGENT => text(&value["active"]).to_owned(),
        _ => String::new(),
    })
}

/// How the change of a part is told. Some changes are not worth a word.
fn changed(key: &str, old: Option<&Value>, new: Option<&Value>) -> Result<Option<String>> {
    if let (Some(name), Some(_)) = (key.strip_prefix(ADDED), old) {
        return Ok(Some(match new {
            Some(new) => format!(
                "The context under \"{name}\" changed and supersedes the previous value:\n{}",
                initial(key, new)?
            ),
            None => format!("The context under \"{name}\" no longer applies. Disregard it."),
        }));
    }
    let Some(new) = new else {
        let gone = match key {
            SKILLS => "Skill guidance is no longer available. Do not use any previously listed skill.".to_owned(),
            SERVERS => "MCP server instructions are no longer available.".to_owned(),
            FILES => "Previously loaded instructions no longer apply.".to_owned(),
            AGENT => old.map(|old| text(&old["inactive"]).to_owned()).unwrap_or_default(),
            _ => return Ok(None),
        };
        return Ok(Some(gone));
    };
    let Some(old) = old else { return initial(key, new).map(Some) };
    Ok(match key {
        CODE_MODE => Some(spaces_changed(old, new)?),
        SERVERS => Some(list_changed::<Server>(old, new, &ABOUT_SERVERS)?),
        SKILLS => Some(list_changed::<Skill>(old, new, &ABOUT_SKILLS)?),
        FILES => {
            files_changed(&serde_json::from_value::<Vec<Guide>>(old.clone())?, serde_json::from_value(new.clone())?)
        }
        DATE => Some(format!("Today's date is now: {}", text(new))),
        ENVIRONMENT => Some(format!("The environment you are running in is now:\n{}", text(new))),
        AGENT => {
            let (old, new): (Role, Role) = (serde_json::from_value(old.clone())?, serde_json::from_value(new.clone())?);
            match (old.id == new.id, old.active == new.active) {
                (false, _) => Some(format!("{}\n\n{}", old.inactive, new.active)),
                (true, true) => None,
                (true, false) => Some(new.changed),
            }
        }
        _ => Some(initial(key, new)?),
    })
}

/// How the change of a list is told.
struct About {
    added: &'static str,
    changed: &'static str,
    /// The names go in between.
    gone: [&'static str; 2],
}

const ABOUT_SKILLS: About = About {
    added: "New skills are available in addition to those previously listed:",
    changed: "The following skills have changed. Each entry replaces the previously listed skill with the same ID:",
    gone: ["The following skill IDs are no longer available and must not be used: ", "."],
};

const ABOUT_SERVERS: About = About {
    added: "New MCP server instructions are available in addition to those previously listed:",
    changed: "The following MCP server instructions have changed. Each entry replaces the previously listed server with \
              the same name:",
    gone: ["Instructions for the following MCP servers are no longer available: ", "."],
};

fn entries<'a, T: Listed + 'a>(list: impl IntoIterator<Item = &'a T>) -> String {
    list.into_iter().map(T::entry).collect()
}

fn list_changed<T: Listed + DeserializeOwned>(old: &Value, new: &Value, about: &About) -> Result<String> {
    let old: Vec<T> = serde_json::from_value(old.clone())?;
    let new: Vec<T> = serde_json::from_value(new.clone())?;
    let has = |list: &[T], key: &str| list.iter().any(|item| item.key() == key);
    let gone: Vec<_> = old.iter().map(T::key).filter(|key| !has(&new, key)).collect();
    let (known, added): (Vec<_>, Vec<_>) = new.iter().partition(|item| has(&old, item.key()));
    let other: Vec<_> = known.into_iter().filter(|item| !old.contains(item)).collect();
    let mut lines = vec![];
    for (items, text) in [(added, about.added), (other, about.changed)] {
        if !items.is_empty() {
            lines.push(text.to_owned());
            lines.push(entries(items).trim_end().to_owned());
        }
    }
    if !gone.is_empty() {
        lines.push(format!("{}{}{}", about.gone[0], gone.join(", "), about.gone[1]));
    }
    Ok(lines.join("\n"))
}

fn blocks(catalog: &Value) -> &[Value] {
    catalog["blocks"].as_array().map(Vec::as_slice).unwrap_or_default()
}

/// Tells which groups of tools for scripts are new or gone, or all of them if that is shorter.
fn spaces_changed(old: &Value, new: &Value) -> Result<String> {
    let whole =
        format!("Code Mode catalog updated. This catalog replaces the previous one:\n\n{}", initial(CODE_MODE, new)?);
    let (before, after) = (blocks(old), blocks(new));
    if old["header"] != new["header"] || before.is_empty() || after.is_empty() {
        return Ok(whole);
    }
    let added: Vec<_> =
        after.iter().filter(|block| !before.contains(block)).map(|block| text(&block["text"])).collect();
    let gone = before.iter().filter(|block| !after.iter().any(|other| other["path"] == block["path"]));
    let gone: Vec<_> = gone.map(|block| format!("`{}`", text(&block["path"][0]))).collect();
    let mut change = "Code Mode catalog updated.".to_owned();
    if !added.is_empty() {
        change += "\n\nAdded or updated namespaces (replaces any earlier entry):\n";
        change += &added.join("\n");
    }
    if !gone.is_empty() {
        change += &format!("\n\nNamespaces no longer available (do not call): {}.", gone.join(", "));
    }
    Ok(if change.len() < whole.len() { change } else { whole })
}

fn files_changed(old: &[Guide], new: Vec<Guide>) -> Option<String> {
    let find = |files: &[Guide], path: &str| files.iter().find(|file| file.path == path).cloned();
    let gone = old.iter().filter(|file| find(&new, &file.path).is_none());
    let mut parts: Vec<_> = gone.map(|file| format!("The instructions from {} no longer apply.", file.path)).collect();
    let (known, added): (Vec<_>, Vec<_>) = new.iter().partition(|file| find(old, &file.path).is_some());
    parts.extend(
        added.into_iter().map(|file| format!("New instructions apply from:\n{}", list(std::slice::from_ref(file)))),
    );
    for file in known {
        let before = find(old, &file.path)?;
        if before.content == file.content {
            continue;
        }
        let diff = similar::TextDiff::from_lines(&before.content, &file.content).unified_diff().to_string();
        let diff =
            format!("The instructions from {} changed. Here's the diff:\n```diff\n{}\n```", file.path, diff.trim_end());
        let whole = format!("The instructions changed:\n{}", list(std::slice::from_ref(file)));
        parts.push(if diff.len() < whole.len() { diff } else { whole });
    }
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// The same value always gets the same hash, in whatever order its fields come.
fn hash(value: &Value) -> String {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(fields) => {
                let mut fields: Vec<_> = fields.iter().map(|(key, value)| (key.clone(), sorted(value))).collect();
                fields.sort_by(|(a, _), (b, _)| a.cmp(b));
                fields.into_iter().collect()
            }
            Value::Array(items) => items.iter().map(sorted).collect(),
            other => other.clone(),
        }
    }
    let digest = Sha256::digest(sorted(value).to_string());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn blob(db: &Connection, hash: &Value) -> Result<Value> {
    let mut statement = db.prepare_cached("SELECT value FROM instruction_blob WHERE hash = ?1")?;
    Ok(statement.query_row([text(hash)], |row| row.get(0))?)
}

/// What is new compared to what the model knows, and how it is told.
struct News<'a> {
    /// The hash of every part that is new or gone.
    delta: Hashes,
    texts: Vec<String>,
    /// The new parts themselves.
    parts: IndexMap<String, &'a Value>,
}

fn news<'a>(db: &Connection, known: Option<&Hashes>, parts: &'a Parts) -> Result<News<'a>> {
    let mut news = News { delta: Map::new(), texts: vec![], parts: IndexMap::new() };
    let mut added: Vec<_> = parts.keys().chain(known.iter().flat_map(|known| known.keys())).cloned().collect();
    added.retain(|key| key.starts_with(ADDED));
    added.sort();
    added.dedup();
    for key in ORDER.map(str::to_owned).into_iter().chain(added) {
        let (old, new) = (known.and_then(|known| known.get(&key)), parts.get(&key));
        let hash = new.map(hash);
        if old.map(text) == hash.as_deref() {
            continue;
        }
        if known.is_some() {
            let old = old.map(|old| blob(db, old)).transpose()?;
            news.texts.extend(changed(&key, old.as_ref(), new)?);
        }
        news.parts.extend(hash.clone().zip(new));
        news.delta.insert(key, hash.map_or_else(|| "removed".into(), Value::from));
    }
    Ok(news)
}

/// The parts together with those that clients have added to the session.
fn with_added(db: &Connection, session: &str, parts: &Parts) -> Result<Parts> {
    let mut parts = parts.clone();
    let added = instruction::entries(db, session)?.into_iter().filter(|entry| !entry.removed);
    parts.extend(added.map(|entry| (format!("{ADDED}{}", entry.key), entry.value)));
    Ok(parts)
}

/// Compares the parts with what the model knows, and tells what is new.
pub fn update(write: &mut Write, log: &Log, parts: &Parts) -> Result<()> {
    let known = State::load(write, &log.session)?.map(|state| state.current);
    let initial = known.is_none();
    let parts = with_added(write, &log.session, parts)?;
    let news = news(write, known.as_ref(), &parts)?;
    if news.delta.is_empty() && !initial {
        return Ok(());
    }
    for (hash, value) in news.parts {
        // As text, because a bare string would otherwise be stored without its quotes.
        write
            .prepare_cached("INSERT INTO instruction_blob (hash, value) VALUES (?1, ?2) ON CONFLICT DO NOTHING")?
            .execute(params![hash, value.to_string()])?;
    }
    let text = (!news.texts.is_empty()).then(|| news.texts.join("\n\n"));
    log.record(write, Change::Instructions { delta: news.delta, text, initial })
}

/// The parts of the system prompt as they were first told.
pub fn system(db: &Connection, session: &str) -> Result<String> {
    let Some(state) = State::load(db, session)? else { return Ok(String::new()) };
    let parts = state.initial.iter().map(|(key, hash)| Ok((key.clone(), blob(db, hash)?)));
    render(&parts.collect::<Result<_>>()?)
}

fn render(parts: &Parts) -> Result<String> {
    let added = parts.keys().filter(|key| key.starts_with(ADDED)).map(String::as_str);
    let keys = ORDER.into_iter().chain(added);
    let texts = keys.filter_map(|key| Some(initial(key, parts.get(key)?)));
    Ok(texts.collect::<Result<Vec<_>>>()?.join("\n\n"))
}

type History = Vec<(String, Message)>;

/// What the next request would contain, without telling the session anything: the system prompt, what is new since
/// then, and the conversation.
pub fn preview(db: &Connection, session: &str, parts: &Parts) -> Result<(String, Option<String>, History)> {
    let history = message::history(db, session)?;
    let parts = with_added(db, session, parts)?;
    let Some(state) = State::load(db, session)? else { return Ok((render(&parts)?, None, history)) };
    let news = news(db, Some(&state.current), &parts)?;
    let update = (!news.texts.is_empty()).then(|| news.texts.join("\n\n"));
    Ok((system(db, session)?, update, history))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_ignore_the_order_of_fields() {
        assert_eq!(hash(&json!({"a": 1, "b": [{"c": 2, "d": 3}]})), hash(&json!({"b": [{"d": 3, "c": 2}], "a": 1})));
    }

    #[test]
    fn small_changes_are_told_as_a_diff() {
        let file = |content: String| Guide { path: "/a".to_owned(), content };
        let long = "line\n".repeat(40);
        let text = files_changed(&[file(long.clone())], vec![file(format!("{long}more\n"))]).unwrap();
        assert!(text.starts_with("The instructions from /a changed.") && text.contains("+more"));
        assert_eq!(files_changed(&[file(long.clone())], vec![file(long)]), None);
    }
}
