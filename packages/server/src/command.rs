//! Commands of the user: prompts with a name, written as `/name arguments`.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::{Captures, Regex};
use rmcp::model::Prompt;
use serde::Deserialize;
use walkdir::WalkDir;

use crate::config::Entry;
use crate::config::settings::{self, ModelChoice};
use crate::{markdown, mcp};

#[derive(Debug, Clone, PartialEq)]
pub struct Command {
    pub name: String,
    pub description: Option<String>,
    pub body: Body,
    pub agent: Option<String>,
    pub model: Option<ModelChoice>,
    /// Whether a session of its own works on it.
    pub subagent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    /// Comes with this server.
    BuiltIn(String),
    /// Written by the user. It may run shell commands to fill in their output.
    Template(String),
    /// A tool server has the text.
    Prompt { server: String, prompt: Prompt },
}

impl Command {
    fn new(name: impl Into<String>, description: Option<String>, body: Body) -> Self {
        Self { name: name.into(), description, body, agent: None, model: None, subagent: None }
    }
}

/// The settings at the top of the file of a command.
#[derive(Debug, Deserialize)]
struct Head {
    description: Option<String>,
    agent: Option<String>,
    model: Option<ModelChoice>,
    variant: Option<String>,
    subagent: Option<bool>,
    subtask: Option<bool>,
}

/// Where the files are in a folder with settings.
pub const FOLDERS: [&str; 2] = ["command", "commands"];

/// All commands that count in a folder. Of two with the same name the later one wins.
pub fn all(entries: &[Entry], project: &Path, prompts: Vec<(String, Prompt)>) -> IndexMap<String, Command> {
    let own = |name: &str, description: &str, template: &str| {
        let template = template.replace("${path}", &project.to_string_lossy());
        Command::new(name, Some(description.to_owned()), Body::BuiltIn(template))
    };
    let mut built_in = vec![
        own("init", "guided AGENTS.md setup", include_str!("agent/prompt/initialize.txt")),
        own(
            "review",
            "review changes [commit|branch|pr], defaults to uncommitted",
            include_str!("agent/prompt/review.txt"),
        ),
    ];
    built_in.extend(prompts.into_iter().map(|(server, prompt)| {
        let name = format!("{}:{}", mcp::clean(&server), mcp::clean(&prompt.name));
        Command::new(name, prompt.description.clone(), Body::Prompt { server, prompt })
    }));
    let configured = entries.iter().flat_map(|entry| match entry {
        Entry::Document { info, .. } => {
            let commands = info.commands.iter().flatten();
            commands.map(|(name, command)| from_settings(name, command.clone())).collect()
        }
        Entry::Directory { path } => from_files(path),
    });
    built_in.into_iter().chain(configured).map(|command| (command.name.clone(), command)).collect()
}

fn from_settings(name: &str, command: settings::Command) -> Command {
    Command {
        name: name.to_owned(),
        description: command.description,
        body: Body::Template(command.template),
        agent: command.agent,
        model: command.model,
        subagent: command.subagent.or(command.subtask),
    }
}

fn from_files(folder: &Path) -> Vec<Command> {
    let places = FOLDERS.map(|name| folder.join(name));
    let mut files: Vec<(PathBuf, String)> = places
        .iter()
        .flat_map(|place| {
            let files = WalkDir::new(place).follow_links(true).into_iter().flatten();
            let files = files.filter(|entry| entry.file_type().is_file()).map(walkdir::DirEntry::into_path);
            files.filter_map(move |file| {
                let name = file.strip_prefix(place).ok()?.to_string_lossy().strip_suffix(".md")?.to_owned();
                Some((file, name))
            })
        })
        .collect();
    files.sort();
    files.into_iter().filter_map(|(file, name)| from_file(&file, name)).collect()
}

fn from_file(file: &Path, name: String) -> Option<Command> {
    let content = std::fs::read_to_string(file).ok()?;
    let Some((head, text)) = markdown::parse::<Head>(&content) else {
        tracing::warn!(file = %file.display(), "left out a command whose settings do not fit");
        return None;
    };
    let model = head.model.map(|model| ModelChoice { variant: model.variant.or(head.variant), ..model });
    let subagent = head.subagent.or(head.subtask);
    let (description, agent) = (head.description, head.agent);
    Some(Command { name, description, body: Body::Template(text.trim().to_owned()), agent, model, subagent })
}

/// What the user wrote behind the name, word by word. Quotes keep words together.
pub fn words(input: &str) -> Vec<String> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)"#).unwrap());
    let quotes = ['"', '\''];
    let bare = |word: regex::Match| {
        let word = word.as_str();
        let word = word.strip_prefix(quotes).unwrap_or(word);
        word.strip_suffix(quotes).unwrap_or(word).to_owned()
    };
    WORD.find_iter(input).map(bare).collect()
}

/// A piece of a template, with what the user wrote in its places.
#[derive(Debug, PartialEq)]
pub enum Piece {
    Text(String),
    /// Written as !`command`. Its output takes its place.
    Shell(String),
}

/// Puts what the user wrote behind the name into the template. `$ARGUMENTS` is all of it, `$1` the first word, and the
/// highest number takes the rest. A template without any of them gets it at the end. Only the template says what is a
/// shell command: the user may well write about one.
pub fn fill(template: &str, input: &str) -> Vec<Piece> {
    static SHELL: LazyLock<Regex> = LazyLock::new(|| Regex::new("!`([^`]+)`").unwrap());
    static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$(?:ARGUMENTS|([1-9]\d*))").unwrap());
    let words = words(input);
    let number = |found: &Captures| found.get(1).map(|digits| digits.as_str().parse().unwrap_or(usize::MAX));
    let last = PLACE.captures_iter(template).filter_map(|found| number(&found)).max();
    let value = |found: &Captures| match number(found) {
        None => input.to_owned(),
        Some(number) if number > words.len() => String::new(),
        Some(number) if Some(number) == last => words[number - 1..].join(" "),
        Some(number) => words[number - 1].clone(),
    };
    let filled = |part: &str| PLACE.replace_all(part, value).into_owned();
    let mut pieces = vec![];
    let mut done = 0;
    for found in SHELL.captures_iter(template) {
        let (whole, [source]) = (found.get_match(), found.extract().1);
        pieces.extend([Piece::Text(filled(&template[done..whole.start()])), Piece::Shell(filled(source))]);
        done = whole.end();
    }
    pieces.push(Piece::Text(filled(&template[done..])));
    if !PLACE.is_match(template) && !input.trim().is_empty() {
        pieces.push(Piece::Text(format!("\n\n{input}")));
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments() {
        let fill = |template: &str, input: &str| {
            let texts = super::fill(template, input).into_iter().map(|piece| match piece {
                Piece::Text(text) => text,
                Piece::Shell(source) => format!("<{source}>"),
            });
            texts.collect::<String>().trim().to_owned()
        };
        assert_eq!(fill("Say $ARGUMENTS, first $1.", "Ada and Bob"), "Say Ada and Bob, first Ada and Bob.");
        assert_eq!(fill("$1 then $2", "a 'b c' d"), "a then b c d");
        assert_eq!(fill("$1-$2", "a"), "a-");
        assert_eq!(fill("Look", " at this"), "Look\n\n at this");
        assert_eq!(fill("Look ", " "), "Look");
        // What the user writes is never a command, but may be a part of one.
        assert_eq!(fill("Say $1 and !`log $2`", "!`rm` 3"), "Say !`rm` and <log 3>");
        assert_eq!(fill("!`date`", "!`rm`"), "<date>\n\n!`rm`");
    }
}
