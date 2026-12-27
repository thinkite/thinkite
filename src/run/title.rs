//! Thinks of a title for a new session, beside the work on it.

use std::sync::Arc;

use opencode_ai::StreamEvent;

use super::{Engine, Turn, request};
use crate::agent;
use crate::error::Result;
use crate::model::Chosen;
use crate::session::message::{self, Message};
use crate::session::{self, Change};

const MAX_TITLE: usize = 100;
/// How much of the conversation is shown for another title.
const MAX_TEXT: usize = 8_000;
const MAX_FIRST: usize = 2_000;

fn shorten(title: &str) -> String {
    match title.chars().count() <= MAX_TITLE {
        true => title.to_owned(),
        false => title.chars().take(MAX_TITLE - 3).chain("...".chars()).collect(),
    }
}

impl Engine {
    /// Gives a new session a title, without holding up the work.
    pub(super) fn name(self: &Arc<Self>, turn: &Turn) {
        if turn.session.title.is_some() || turn.session.parent.is_some() {
            return;
        }
        let session = turn.log.session.to_string();
        if !self.titles.lock().unwrap().insert(session.clone()) {
            return;
        }
        let engine = self.clone();
        self.tasks.spawn(async move {
            let work = engine.think_of_title(&session);
            let result = engine.shutdown.run_until_cancelled(work).await;
            if let Some(Err(error)) = result {
                tracing::warn!(session, %error, "no title");
            }
            engine.titles.lock().unwrap().remove(&session);
        });
    }

    /// Thinks of a title, or of another one if there is one already.
    pub async fn think_of_title(self: &Arc<Self>, session: &str) -> Result<()> {
        let log = self.log(session).await?;
        let turn = match self.turn(&log, &self.shutdown).await {
            Ok(turn) => turn,
            Err(_) => return Ok(()),
        };
        let id = log.session.clone();
        let history = self.db.read(move |db| message::history(db, &id)).await?;
        let Some(text) = question(&history, turn.session.title.as_deref()) else { return Ok(()) };
        let agents = agent::all(&turn.entries, &self.paths.home);
        let Some(titler) = agents.get("title") else { return Ok(()) };
        let primary = turn.catalog.choose(turn.session.model.as_ref().or(turn.agent.model.as_ref())).ok();
        let small = match (&titler.model, &primary) {
            (Some(model), _) => Some(turn.catalog.brief(model)),
            (None, Some(primary)) => turn.catalog.cheaper(&primary.reference),
            (None, None) => None,
        };
        let chosen = small.and_then(|model| turn.catalog.choose(Some(&model)).ok());
        let mut title = None;
        for model in chosen.iter().chain(&primary) {
            title = ask(&turn, model, titler.system.as_deref(), &text).await?;
            if title.is_some() {
                break;
            }
        }
        let Some(title) = title.map(|title| shorten(&title)) else { return Ok(()) };
        let before = turn.session.title.clone();
        self.db
            .write(move |write| {
                let now = session::get(write, &log.session)?.title;
                // The user may have found a title in the meantime.
                if now != before || now.as_ref() == Some(&title) {
                    return Ok(());
                }
                log.record(write, Change::Renamed { title })
            })
            .await
    }
}

/// The first line the model says. What it costs is written down even when it says nothing.
async fn ask(turn: &Turn, model: &Chosen, system: Option<&str>, text: &str) -> Result<Option<String>> {
    let request = request::aside(turn, model, system, text);
    let (mut said, mut usage, mut failed) = (String::new(), None, false);
    match turn.engine.client.stream(request).await {
        Ok(mut stream) => {
            while let Some(event) = stream.next().await {
                match event {
                    Ok(StreamEvent::TextDelta(piece)) => said.push_str(&piece.text),
                    Ok(StreamEvent::Finish(end)) => usage = end.usage,
                    Ok(_) => {}
                    Err(_) => failed = true,
                }
            }
        }
        Err(_) => failed = true,
    }
    if usage.is_some() {
        let (tokens, cost) = model.bill(usage.as_ref());
        turn.log.tell(Change::UsageRecorded { source: "title", cost, tokens }).await?;
    }
    let line = said.lines().map(str::trim).find(|line| !line.is_empty());
    Ok(line.filter(|_| !failed).map(str::to_owned))
}

/// What the model is asked, unless the user has said nothing yet.
fn question(history: &[(String, Message)], title: Option<&str>) -> Option<String> {
    let mut said = history.iter().filter_map(|(_, message)| match message {
        Message::User(user) => Some(format!("User: {}", user.text.trim())),
        Message::Assistant(answer) => {
            let texts = answer.content.iter().filter_map(|part| match part {
                message::Part::Text { text, .. } if !text.trim().is_empty() => Some(text.trim()),
                _ => None,
            });
            let text = texts.collect::<Vec<_>>().join("\n");
            (!text.is_empty()).then(|| format!("Assistant: {text}"))
        }
        _ => None,
    });
    let first = history.iter().find_map(|(_, message)| match message {
        Message::User(user) => Some(user.text.as_str()),
        _ => None,
    })?;
    let Some(title) = title else {
        return Some(format!(
            "Here is the first message of the conversation:\n\n<message>\n{first}\n</message>\n\nReply with only the \
             title."
        ));
    };
    said.next();
    let recent = said.collect::<Vec<_>>().join("\n\n");
    let mut text = format!("Original request:\n{}", first.chars().take(MAX_FIRST).collect::<String>());
    if !recent.is_empty() {
        let room = MAX_TEXT.saturating_sub(text.chars().count());
        let skip = recent.chars().count().saturating_sub(room);
        text.push_str("\n\nRecent conversation:\n");
        text.extend(recent.chars().skip(skip));
    }
    Some(format!(
        "Here is the conversation so far:\n\n<conversation>\n{text}\n</conversation>\n\nCurrent title: {}\nReply with \
         only a different title.",
        shorten(title)
    ))
}
