//! Writes a summary before it is needed, so that nobody has to wait for it.
//!
//! It takes the better part of a minute to write one. So it begins when the conversation comes near its limit, and covers
//! everything before the latest answer: the provider has just read that and still remembers it, which makes it cheap.
//! It is only used once the conversation is really too long, together with everything that was said since.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::sync::watch;
use tokio_util::task::AbortOnDropHandle;

use super::Turn;
use super::compaction::{self, Context, Summary};
use super::estimate::{self, Estimate};
use crate::id;
use crate::model::Chosen;
use crate::session::message::Message;
use crate::session::plain;
use crate::tool::Definition;

/// How many tokens before the limit it begins. That is about what a conversation grows by in the meantime.
const LEAD: u64 = 60_000;
/// Providers remember a request for five minutes. This much of that has to be left, in milliseconds.
const REMEMBERED: i64 = 5 * 60_000 - 30_000;
/// How much may have been said since, in percent of the longest request.
const TAIL_SHARE: u64 = 40;
const MAX_FAILURES: u32 = 2;

/// The summaries that wait to be used, by session.
#[derive(Default)]
pub struct Ahead(Mutex<HashMap<String, Held>>);

pub struct Held {
    /// The message that the conversation began with. Another one means that the summary is of something else.
    first: String,
    /// The first message that is not in the summary.
    keep: String,
    /// How many tokens may have been said since.
    limit: u64,
    /// How often it went wrong for this conversation.
    failures: u32,
    /// Nothing while it is being written, and then nothing again if it failed.
    result: watch::Receiver<Option<Option<Summary>>>,
    _task: AbortOnDropHandle<()>,
}

/// All that the request is made of, for a task that outlives the step.
struct Material {
    turn: Turn,
    model: Chosen,
    tools: Vec<Definition>,
    system: String,
    history: Vec<(String, Message)>,
}

impl Ahead {
    pub fn take(&self, session: &str) -> Option<Held> {
        self.0.lock().unwrap().remove(session)
    }

    /// Stops writing the summary. One that is finished costs nothing to keep.
    pub fn stop(&self, session: &str) {
        self.0.lock().unwrap().retain(|id, held| id != session || held.result.borrow().is_some());
    }

    /// Begins to write a summary if it will be needed soon.
    pub fn prepare(&self, context: &Context<'_>, size: Estimate) {
        let Context { turn, model, history, .. } = *context;
        let settings = compaction::settings(&turn.entries);
        if settings.background == Some(false) || settings.auto == Some(false) {
            return;
        }
        let Some(ceiling) = compaction::ceiling(model.window(), settings.buffer.as_ref()) else { return };
        let provider = &model.reference.provider;
        let mut counted = history.iter().filter_map(|(_, message)| Some(estimate::counted(message, provider)?.1));
        let begun = counted.next().unwrap_or_default();
        if size.total() < ceiling - LEAD.min(ceiling.saturating_sub(begun) / 2) {
            return;
        }

        let last = history
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, (id, message))| Some((index, id, estimate::counted(message, provider)?.0)));
        let Some((index @ 1.., keep, answer)) = last else { return };
        let mut all = self.0.lock().unwrap();
        let mut failures = 0;
        if let Some(held) = all.get(&*turn.log.session) {
            let failed = held.result.borrow().as_ref().is_some_and(Option::is_none);
            failures = held.failures + u32::from(failed);
            if let Some(tail) = held.tail(history) {
                // To sum up the same again would be the same request.
                if (!failed && tail <= held.limit) || held.keep == *keep || failures >= MAX_FAILURES {
                    return;
                }
            }
            all.remove(&*turn.log.session);
        }
        // Only what the provider still remembers is cheap.
        if answer.model != model.reference || id::now() - answer.time.created > REMEMBERED {
            return;
        }

        let writer = compaction::writer(turn).unwrap_or_else(|| model.clone());
        let budget = compaction::budget(&writer, &settings);
        let material = Material {
            turn: Turn { stop: turn.engine.shutdown.clone(), ..turn.clone() },
            model: writer,
            tools: context.tools.to_vec(),
            system: context.system.to_owned(),
            history: history[..index].to_vec(),
        };
        let (tell, result) = watch::channel(None);
        let task = tokio::spawn(async move {
            let Material { turn, model, tools, system, history } = &material;
            let context = Context { turn, model, tools, system, history };
            let summary = compaction::run_quietly(context, budget).await;
            if let Err(super::End::Failed(problem)) = &summary {
                tracing::warn!(session = %turn.log.session, "no summary ahead of time: {}", problem.message);
            }
            let _ = tell.send(Some(summary.ok()));
        });
        let held = Held {
            first: history[0].0.clone(),
            keep: keep.clone(),
            limit: budget * TAIL_SHARE / 100,
            failures,
            result,
            _task: AbortOnDropHandle::new(task),
        };
        all.insert(turn.log.session.to_string(), held);
    }
}

impl Held {
    /// How many tokens were said since. Nothing if the summary is not of this conversation any more.
    fn tail(&self, history: &[(String, Message)]) -> Option<u64> {
        history.first().filter(|(id, _)| *id == self.first)?;
        let index = history.iter().position(|(id, _)| *id == self.keep)?;
        let texts: Vec<_> = history[index..].iter().filter_map(|(_, message)| plain::text(message)).collect();
        Some(estimate::text(&texts.join("\n\n")))
    }

    /// Waits for the summary if it can be used, and otherwise throws it away.
    pub async fn finish(mut self, context: &Context<'_>, budget: u64) -> Option<Summary> {
        self.tail(context.history).filter(|tail| *tail <= budget * TAIL_SHARE / 100)?;
        let summary = self.result.wait_for(Option::is_some).await.ok()?.clone().flatten()?;
        Some(Summary { keep: Some(self.keep), ..summary })
    }
}
