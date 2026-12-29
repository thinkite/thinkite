//! About how many tokens a request has. Nobody counts them exactly before the provider does.

use crate::attachment::{self, Piece};
use crate::session::message::{Assistant, Content, Message, Part, ToolState};
use crate::tool::Definition;

/// Bytes in a token, roughly.
const TOKEN: u64 = 4;
const IMAGE: u64 = 1_500;
const PDF: u64 = 2_000;
/// Bytes of base64 for each token of a video or a recording, at a common quality.
const VIDEO: u64 = 500;
const AUDIO: u64 = 650;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Estimate {
    /// What the provider counted with the last answer.
    pub counted: u64,
    /// Everything it has not seen yet.
    pub guessed: u64,
}

impl Estimate {
    pub fn guessed(guessed: u64) -> Self {
        Self { counted: 0, guessed }
    }

    pub fn total(self) -> u64 {
        self.counted + self.guessed
    }
}

pub fn text(text: &str) -> u64 {
    (text.len() as u64 + TOKEN / 2) / TOKEN
}

/// The part of a request that is there before the conversation.
pub fn fixed(system: &str, tools: &[Definition]) -> u64 {
    let tool = |tool: &Definition| text(&tool.name) + text(&tool.description) + text(&tool.parameters.to_string());
    text(system) + tools.iter().map(tool).sum::<u64>()
}

/// How long the request for an answer was, if its provider has said so. Counts of other providers are not trusted.
pub fn counted<'a>(message: &'a Message, provider: &str) -> Option<(&'a Assistant, u64)> {
    let Message::Assistant(answer) = message else { return None };
    let tokens = answer.tokens.as_ref().filter(|_| answer.model.provider == provider && answer.error.is_none())?;
    let read = tokens.input + tokens.cache.read + tokens.cache.write;
    (read > 0).then_some((answer, read as u64))
}

/// A whole request.
pub fn request(history: &[(String, Message)], provider: &str, fixed: u64) -> Estimate {
    let last = history.iter().enumerate().rev().find_map(|(index, (_, message))| {
        let (answer, read) = counted(message, provider)?;
        let tokens = answer.tokens.as_ref()?;
        Some((index, answer, read + (tokens.output + tokens.reasoning) as u64))
    });
    match last {
        // What its tools gave came after the count.
        Some((index, answer, counted)) => {
            Estimate { counted, guessed: results(answer) + messages(&history[index + 1..]) }
        }
        None => Estimate::guessed(fixed + messages(history)),
    }
}

pub fn messages(history: &[(String, Message)]) -> u64 {
    history.iter().map(|(_, message)| self::message(message)).sum()
}

fn message(message: &Message) -> u64 {
    match message {
        Message::User(user) => {
            let skills = user.skills.iter().filter_map(|skill| skill.text.as_deref()).map(text).sum::<u64>();
            let piece = |piece: &Piece| match piece {
                Piece::Text(piece) => text(piece),
                Piece::Media { data, mime, .. } => media(mime, data.len()),
            };
            text(&user.words()) + skills + attachment::pieces(&user.files).iter().map(piece).sum::<u64>()
        }
        Message::Synthetic { text } | Message::System { text } => self::text(text),
        Message::Moved { location } => text(&location.directory) + 10,
        Message::Compaction(compaction) => text(&compaction.summary) + text(compaction.recent()) + 50,
        Message::Assistant(answer) => {
            let said = |part: &Part| match part {
                Part::Text { text, .. } | Part::Reasoning { text, .. } => self::text(text),
                Part::Tool(tool) => text(&tool.name) + input(&tool.state),
            };
            answer.content.iter().map(said).sum::<u64>() + results(answer)
        }
        Message::Shell | Message::ModelSwitched { .. } | Message::Other => 0,
    }
}

fn input(state: &ToolState) -> u64 {
    match state {
        ToolState::Streaming { input } => text(input),
        ToolState::Running { input, .. } | ToolState::Completed { input, .. } | ToolState::Error { input, .. } => {
            text(&input.to_string())
        }
    }
}

fn results(answer: &Assistant) -> u64 {
    let content = |content: &Content| match content {
        Content::Text { text } => self::text(text),
        Content::File { uri, mime, .. } => media(mime, uri.len()),
    };
    let result = |part: &Part| match part {
        Part::Tool(tool) => match &tool.state {
            ToolState::Completed { content: output, .. } => output.iter().map(content).sum(),
            ToolState::Error { error, content: output, .. } => {
                text(&error.message) + output.iter().flatten().map(content).sum::<u64>()
            }
            _ => 0,
        },
        _ => 0,
    };
    answer.content.iter().map(result).sum()
}

/// `size` is that of the base64.
fn media(mime: &str, size: usize) -> u64 {
    match mime.split('/').next() {
        Some("image") => IMAGE,
        Some("video") => size as u64 / VIDEO,
        Some("audio") => size as u64 / AUDIO,
        _ if mime == "application/pdf" => PDF,
        _ => size as u64 / TOKEN,
    }
}
