//! Messages as plain text, the way a summary keeps the newest of them.

use super::message::{Content, Message, Part, ToolState, UsedSkill};

const MAX_OUTPUT: usize = 1_250;

/// Nothing for messages that say nothing by themselves.
pub fn text(message: &Message) -> Option<String> {
    let text = match message {
        Message::User(user) => {
            let skill =
                |skill: &UsedSkill| Some(format!("[Skill activated: {}]\n{}", skill.name, skill.text.as_ref()?));
            let skills = user.skills.iter().filter_map(skill);
            let files = user.files.iter().map(|file| format!("[Attached {}: {}]", file.mime, file.label()));
            let said = format!("[User]: {}", user.words());
            skills.chain([said]).chain(files).collect::<Vec<_>>().join("\n")
        }
        Message::Moved { location } => {
            format!("[User]: The working directory has been changed to {}.", location.directory)
        }
        Message::Assistant(answer) => answer.content.iter().filter_map(part).collect::<Vec<_>>().join("\n"),
        Message::Synthetic { text } => format!("[Synthetic context]: {text}"),
        Message::Shell
        | Message::System { .. }
        | Message::ModelSwitched { .. }
        | Message::Compaction(_)
        | Message::Other => String::new(),
    };
    Some(text).filter(|text| !text.is_empty())
}

/// All of them, one after the other.
pub fn join<'a>(messages: impl IntoIterator<Item = &'a Message>) -> String {
    messages.into_iter().filter_map(text).collect::<Vec<_>>().join("\n\n")
}

/// Reasoning is left out. Written out as text it reads like an attempt to get at the thoughts of the model.
fn part(part: &Part) -> Option<String> {
    let tool = match part {
        Part::Text { text, .. } => return Some(format!("[Assistant]: {text}")),
        Part::Reasoning { .. } => return None,
        Part::Tool(tool) => tool,
    };
    let call = |input: &dyn std::fmt::Display| format!("[Assistant tool call]: {}({input})", tool.name);
    let arguments = |input: &serde_json::Value| match input.as_str() {
        Some(text) => call(&text),
        None => call(input),
    };
    Some(match &tool.state {
        ToolState::Streaming { input } => call(input),
        ToolState::Running { input, .. } => arguments(input),
        ToolState::Completed { input, content: output, .. } => {
            format!("{}\n[Tool result]: {}", arguments(input), cut(&content(output)))
        }
        ToolState::Error { input, error, .. } => format!("{}\n[Tool error]: {}", arguments(input), error.message),
    })
}

pub fn content(content: &[Content]) -> String {
    let one = |item: &Content| match item {
        Content::Text { text } => text.clone(),
        Content::File { mime, name: Some(name), .. } => format!("[Attached {mime}: {name}]"),
        Content::File { mime, name: None, .. } => format!("[Attached {mime}]"),
    };
    content.iter().map(one).collect::<Vec<_>>().join("\n")
}

fn cut(output: &str) -> String {
    match output.char_indices().nth(MAX_OUTPUT) {
        Some((end, _)) => format!("{}\n[truncated]", &output[..end]),
        None => output.to_owned(),
    }
}
