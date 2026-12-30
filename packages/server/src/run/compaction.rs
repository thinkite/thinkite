//! Summarises the conversation, so that it fits into what the model can read at once.
//!
//! The model gets the same request as always with one more message, which asks for the summary. That way the provider
//! can reuse what it has read. The newest messages are kept word for word beside the summary. A request that is too
//! long is written out as plain text, in which older exchanges are shortened first.

use opencode_ai as ai;
use opencode_ai::{AiErrorReason, StreamEvent};
use tokio::time::sleep;

use super::estimate::{self, Estimate};
use super::{End, Log, Turn, request};
use crate::agent;
use crate::config::Entry;
use crate::config::settings::{Buffer, Compaction as Settings};
use crate::model::Chosen;
use crate::model::failure::{Patience, problem};
use crate::session::change::Trigger;
use crate::session::message::{Compaction, Content, Message, Part, Problem, ToolState};
use crate::session::{Change, Tokens, plain};
use crate::tool::Definition;

/// How much of the newest messages is kept word for word, in tokens.
const KEEP: u64 = 15_000;
/// What at least stays free for an answer, and for the summary.
const RESERVE: u64 = 16_000;
/// The share of the window that stays free, in percent.
const RESERVE_SHARE: u64 = 15;
/// Assumed when nobody knows how much a model can read.
const USUAL_WINDOW: u64 = 200_000;
/// A summary may be this long if there is any room at all.
const MIN_OUTPUT: u64 = 32_000;
/// When a request is refused as too long, the next ones aim at these shares of it, in percent.
const SHARES: [u64; 4] = [85, 70, 50, 35];
/// How much of a long text stays when it is shortened, half of it from the start and half from the end.
const EXCERPT: usize = 2_000;

const TEMPLATE: &str = include_str!("text/template.txt");
const RULES: &str = include_str!("text/rules.txt");
const NUDGE: &str = "The previous response did not fill in the required summary template. Do not call tools. Return \
    the summary as text using the exact section headings from the template.";

/// Everything a request is made of.
#[derive(Clone, Copy)]
pub struct Context<'a> {
    pub turn: &'a Turn,
    pub model: &'a Chosen,
    pub tools: &'a [Definition],
    pub system: &'a str,
    pub history: &'a [(String, Message)],
}

/// Why there is a summary now.
#[derive(Debug, Clone)]
pub enum Cause {
    /// The user asks for it. This is the ID of the request.
    Wanted(String),
    /// The conversation comes close to what the model can read.
    Full,
    /// The provider has just refused it.
    Refused(Estimate),
}

/// The settings that count. A later file changes only what it names.
pub(super) fn settings(entries: &[Entry]) -> Settings {
    let mut all = Settings::default();
    for entry in entries {
        let Entry::Document { info, .. } = entry else { continue };
        let Some(new) = info.compaction.clone() else { continue };
        all.auto = new.auto.or(all.auto);
        all.background = new.background.or(all.background);
        all.keep = new.keep.or(all.keep);
        all.buffer = new.buffer.or(all.buffer);
    }
    all
}

pub fn is_automatic(turn: &Turn) -> bool {
    settings(&turn.entries).auto != Some(false)
}

/// The largest request that still leaves room for an answer. Nothing if nobody knows how much the model can read.
pub(super) fn ceiling(window: Option<u64>, buffer: Option<&Buffer>) -> Option<u64> {
    let window = window?;
    let free = match buffer {
        Some(Buffer::Tokens(tokens)) => Some(*tokens),
        Some(Buffer::Share(share)) => Some((window as f64 * share.value() / 100.0).round() as u64),
        None => None,
    };
    let usual = (window * RESERVE_SHARE / 100).max(if window >= 2 * RESERVE { RESERVE } else { 0 });
    Some(window - free.filter(|free| *free < window).unwrap_or(usual))
}

/// The summary that the conversation starts with, if there is one.
fn previous(history: &[(String, Message)]) -> Option<&Compaction> {
    match history.first() {
        Some((_, Message::Compaction(summary))) if summary.is_completed() => Some(summary),
        _ => None,
    }
}

fn previous_size(history: &[(String, Message)]) -> u64 {
    previous(history).map_or(0, |summary| estimate::text(&request::previous(summary).text()))
}

impl Context<'_> {
    pub fn estimate(&self) -> Estimate {
        let fixed = estimate::fixed(&request::system(self.turn, self.model, self.tools, self.system), self.tools);
        estimate::request(self.history, &self.model.reference.provider, fixed)
    }

    /// Whether the conversation should be summarised before the next request.
    pub fn is_full(&self, estimate: Estimate) -> bool {
        let settings = settings(&self.turn.entries);
        // Right after a summary there is nothing to gain.
        let fresh = matches!(self.history.last(), Some((_, Message::Compaction(summary))) if summary.is_completed());
        let ceiling = ceiling(self.model.window(), settings.buffer.as_ref());
        settings.auto != Some(false) && !fresh && ceiling.is_some_and(|ceiling| estimate.total() >= ceiling)
    }
}

/// The model that writes the summaries, if it is not the one of the session.
pub(super) fn writer(turn: &Turn) -> Option<Chosen> {
    let agents = agent::all(&turn.entries, &turn.engine.paths.home);
    turn.catalog.choose(Some(agents.get("compaction")?.model.as_ref()?)).ok()
}

/// How long a request for a summary should be at most.
pub(super) fn budget(model: &Chosen, settings: &Settings) -> u64 {
    ceiling(model.window().or(Some(USUAL_WINDOW)), settings.buffer.as_ref()).unwrap_or_default()
}

/// Tells that there is no summary.
pub async fn give_up(log: &Log, cause: &Cause, end: &End, spent: Option<Spent>) -> Result<(), End> {
    let (reason, input) = match cause {
        Cause::Wanted(input) => (Trigger::Manual, Some(input.clone())),
        Cause::Full | Cause::Refused(_) => (Trigger::Auto, None),
    };
    let error = match (end, reason) {
        (End::Failed(error), _) => error.clone(),
        (End::Interrupted, Trigger::Manual) => Problem::aborted("Compaction cancelled"),
        (End::Interrupted, Trigger::Auto) => Problem::new("compaction.interrupted", "Compaction was interrupted"),
    };
    let (cost, tokens) = spent.unzip();
    Ok(log.tell(Change::CompactionFailed { reason, input, error, cost, tokens }).await?)
}

/// Puts a summary in the place of the conversation, and tells how it went. The beginning of one that the user wants has
/// been told already.
pub async fn run(context: &Context<'_>, cause: Cause) -> Result<(), End> {
    let turn = context.turn;
    let held = turn.engine.ahead.take(&turn.log.session);
    let settings = settings(&turn.entries);
    let writer = writer(turn);
    let model = writer.as_ref().unwrap_or(context.model);
    let context = Context { model, ..*context };
    let usual = budget(model, &settings);
    let (budget, reason) = match &cause {
        Cause::Wanted(_) => (usual, Trigger::Manual),
        Cause::Full => (usual, Trigger::Auto),
        Cause::Refused(estimate) => (usual.min(estimate.total() * SHARES[0] / 100), Trigger::Auto),
    };
    if reason == Trigger::Auto {
        turn.log.tell(Change::CompactionStarted { reason, input: None }).await?;
    }
    let ready = async {
        match held {
            Some(held) => held.finish(&context, budget).await,
            None => None,
        }
    };
    let ready = tokio::select! {
        ready = ready => ready,
        () = turn.stop.cancelled() => {
            give_up(&turn.log, &cause, &End::Interrupted, None).await?;
            return Err(End::Interrupted);
        }
    };
    let summary = match ready {
        Some(summary) => summary,
        None => {
            let keep = settings.keep.and_then(|keep| keep.tokens).unwrap_or(KEEP);
            let mut work = Work { context, quiet: false, spent: None };
            match work.summarise(&cause, budget, keep).await {
                Ok((text, keep)) => Summary { text, keep, spent: work.spent },
                Err(end) => {
                    give_up(&turn.log, &cause, &end, work.spent).await?;
                    return Err(end);
                }
            }
        }
    };
    let (cost, tokens) = summary.spent.unzip();
    let (model, account) = (model.reference.clone(), model.account.clone());
    let ended =
        Change::CompactionEnded { reason, model, account, text: summary.text, cost, tokens, keep: summary.keep };
    turn.log.tell(ended).await?;
    turn.engine.limits.forget(&turn.log.session);
    Ok(())
}

/// Sums up the whole conversation without telling anybody but the bill.
pub(super) async fn run_quietly(context: Context<'_>, budget: u64) -> Result<Summary, End> {
    let mut work = Work { context, quiet: true, spent: None };
    let (text, _) = work.summarise(&Cause::Full, budget, 0).await?;
    Ok(Summary { text, keep: None, spent: work.spent })
}

/// What requests have cost.
pub type Spent = (f64, Tokens);

#[derive(Debug, Clone)]
pub struct Summary {
    pub text: String,
    /// The first message that is kept word for word beside it.
    pub keep: Option<String>,
    pub spent: Option<Spent>,
}

struct Work<'a> {
    context: Context<'a>,
    /// Whether nobody sees the text as it is written.
    quiet: bool,
    /// What all requests together have cost.
    spent: Option<Spent>,
}

/// Why a request brought no summary.
enum Trouble {
    /// The provider says no, or cannot be reached.
    Provider(ai::AiError),
    End(End),
}

impl<E: Into<End>> From<E> for Trouble {
    fn from(error: E) -> Self {
        Self::End(error.into())
    }
}

fn failed(message: &str) -> End {
    End::Failed(Problem::new("compaction.failed", message))
}

impl Work<'_> {
    /// Returns the summary and the first message that is kept beside it.
    async fn summarise(&mut self, cause: &Cause, budget: u64, keep: u64) -> Result<(String, Option<String>), End> {
        let Context { turn, model, tools, system, history } = self.context;
        let Some(first) = first_kept(history, keep) else {
            return Err(End::Failed(Problem::new("compaction.unavailable", "Nothing to compact yet")));
        };
        let prompt = prompt(previous(history));
        let extra = estimate::text(&prompt) + estimate::text(NUDGE);
        let request = |history| request::build(turn, model, tools, system, history, false);

        let fixed = self.context.estimate_of(&[]);
        // A count helps only if it is of a request like this one, and not if it has just proved too low.
        let counted =
            history.iter().rev().find_map(|(_, message)| estimate::counted(message, &model.reference.provider));
        let whole = match counted {
            Some((answer, _))
                if !matches!(cause, Cause::Refused(_))
                    && answer.model == model.reference
                    && answer.agent == turn.agent.id =>
            {
                self.context.estimate()
            }
            _ => Estimate::guessed(self.context.estimate_of(history)),
        };
        // The messages that are kept do not need to be summarised, but it does no harm.
        let older = first.map_or(history, |first| &history[..first]);
        let older_size = fixed + estimate::messages(older);
        let mut target = budget.saturating_sub(extra);
        let mut fit = match (cause, model.window()) {
            (Cause::Refused(_), _) | (_, None) => target,
            (_, Some(window)) => target.max(window.saturating_sub(RESERVE.min(model.most_output()) + extra)),
        };
        let mut as_text = matches!(cause, Cause::Refused(_));
        let mut refused: Option<(u64, usize)> = None;
        let mut patience = Patience::default();
        let keep = first.map(|first| history[first].0.clone());
        loop {
            let tries = refused.map_or(0, |(_, tries)| tries);
            let (mut request, size, is_text) = if !as_text && whole.total() <= fit {
                (request(history), whole, false)
            } else if !as_text && older_size <= target {
                (request(older), Estimate::guessed(older_size), false)
            } else {
                let room = target.saturating_sub(estimate::text(system));
                let text = match transcript(history, older, room) {
                    Some(text) => text,
                    // Limits and estimates can be wrong, so the first try goes out in any case.
                    None if tries == 0 => transcript(history, older, u64::MAX).unwrap_or_default(),
                    None => {
                        return Err(failed(
                            "The compaction request cannot be reduced further without losing the latest exchange or \
                             checkpoint",
                        ));
                    }
                };
                let mut request = request(&[]);
                request.tools.clear();
                let size = previous_size(history) + estimate::text(&text);
                request.messages = previous(history).map(request::previous).into_iter().collect();
                request.messages.push(ai::Message::user(text));
                (request, Estimate::guessed(estimate::text(system) + size), true)
            };
            request.messages.push(ai::Message::user(prompt.as_str()));
            match self.fill_in(request, size, &prompt).await {
                Ok(text) => return Ok((text, keep)),
                Err(Trouble::End(end)) => return Err(end),
                Err(Trouble::Provider(error)) => match error.reason() {
                    AiErrorReason::PayloadTooLarge | AiErrorReason::MediaLimit if !is_text => as_text = true,
                    AiErrorReason::PayloadTooLarge | AiErrorReason::ContextOverflow => {
                        let Some(share) = SHARES.get(tries) else { return Err(End::Failed(problem(&error))) };
                        let first = refused.map_or(size.total(), |(first, _)| first);
                        refused = Some((first, tries + 1));
                        target = first * share / 100;
                        (fit, as_text) = (target, true);
                    }
                    _ => {
                        let Some(wait) = patience.wait(&error, false) else { return Err(End::Failed(problem(&error))) };
                        tokio::select! {
                            () = sleep(wait) => {}
                            () = turn.stop.cancelled() => return Err(End::Interrupted),
                        }
                    }
                },
            }
        }
    }

    /// Asks for the summary. An answer without any of the headings gets one reminder.
    async fn fill_in(&mut self, mut request: ai::Request, size: Estimate, prompt: &str) -> Result<String, Trouble> {
        let headings: Vec<_> = TEMPLATE.lines().filter(|line| line.starts_with("##")).collect();
        let is_filled = |text: &str| text.lines().any(|line| headings.contains(&line.trim()));
        let model = self.context.model;
        let most = |size: Estimate| {
            let plain = Estimate { counted: size.total(), guessed: 0 };
            model.room(size, 0).max(model.room(plain, 0).min(MIN_OUTPUT))
        };
        let mut size = Estimate { guessed: size.guessed + estimate::text(prompt), ..size };
        request.max_tokens = model.told(most(size));
        let text = self.ask(request.clone()).await?;
        if is_filled(&text) {
            return Ok(text);
        }
        size.guessed += estimate::text(NUDGE);
        request.max_tokens = model.told(most(size));
        request.messages.push(ai::Message::user(NUDGE));
        let text = self.ask(request).await?;
        if is_filled(&text) {
            return Ok(text);
        }
        Err(Trouble::End(match text.trim().is_empty() {
            true => failed("Compaction produced no summary"),
            false => failed("Compaction summary did not match the required template"),
        }))
    }

    async fn ask(&mut self, request: ai::Request) -> Result<String, Trouble> {
        let turn = self.context.turn;
        let read = async {
            let mut stream = turn.engine.client.stream(request).await.map_err(Trouble::Provider)?;
            let mut text = String::new();
            while let Some(event) = stream.next().await {
                match event.map_err(Trouble::Provider)? {
                    StreamEvent::TextDelta(piece) => {
                        text.push_str(&piece.text);
                        if !self.quiet {
                            turn.log.tell(Change::CompactionDelta { text: piece.text }).await?;
                        }
                    }
                    StreamEvent::Finish(end) => {
                        let (tokens, cost) = self.context.model.bill(end.usage.as_ref());
                        return Ok::<_, Trouble>((text, Some((end.finish.reason, cost, tokens))));
                    }
                    _ => {}
                }
            }
            Ok((text, None))
        };
        let (text, end) = tokio::select! {
            biased;
            () = turn.stop.cancelled() => return Err(End::Interrupted.into()),
            result = read => result?,
        };
        let unclear = || {
            let reason = AiErrorReason::Provider { problem: ai::ProviderProblem::Internal, retry_after: None };
            let text = "The provider response ended with an unknown finish reason.";
            Trouble::Provider(ai::AiError::new(reason, text))
        };
        let Some((reason, cost, tokens)) = end else { return Err(unclear()) };
        self.spend(cost, &tokens);
        turn.log.tell(Change::UsageRecorded { source: "compaction", cost, tokens }).await?;
        match reason {
            ai::FinishReason::Unknown => Err(unclear()),
            ai::FinishReason::Error => Err(failed("Compaction generation failed").into()),
            ai::FinishReason::Length => Err(failed("Compaction summary reached the output token limit").into()),
            ai::FinishReason::ContentFilter => {
                let text = "Compaction summary was blocked by the provider";
                Err(End::Failed(Problem::new("provider.content-filter", text)).into())
            }
            _ => Ok(text),
        }
    }

    fn spend(&mut self, cost: f64, new: &Tokens) {
        let (sum, tokens) = self.spent.get_or_insert_default();
        *sum += cost;
        tokens.input += new.input;
        tokens.output += new.output;
        tokens.reasoning += new.reasoning;
        tokens.cache.read += new.cache.read;
        tokens.cache.write += new.cache.write;
    }
}

impl Context<'_> {
    /// A request with these messages, counted from nothing.
    fn estimate_of(&self, history: &[(String, Message)]) -> u64 {
        let system = request::system(self.turn, self.model, self.tools, self.system);
        estimate::fixed(&system, self.tools) + estimate::messages(history)
    }
}

/// The place of the first message that is kept word for word beside the summary, if any is. Nothing at all if there is
/// nothing to summarise.
fn first_kept(history: &[(String, Message)], keep: u64) -> Option<Option<usize>> {
    let texts: Vec<_> =
        history.iter().enumerate().filter_map(|(index, (_, message))| Some((index, plain::text(message)?))).collect();
    let (oldest, _) = texts.first()?;
    let mut size = 0;
    let mut first = None;
    for (index, text) in texts.iter().rev() {
        size += estimate::text(text) + 1;
        if size > keep {
            return Some(first);
        }
        first = Some(*index);
    }
    // Everything fits. To keep it all would only double it, so it is the latest exchange.
    let latest = history.iter().rposition(|(_, message)| matches!(message, Message::User(_)));
    if let Some(latest) = latest.filter(|latest| latest > oldest) {
        return Some(Some(latest));
    }
    // With a summary before it that has kept something, only that summary is worked over.
    Some(previous(history).filter(|summary| !summary.recent().is_empty()).map(|_| *oldest))
}

fn prompt(previous: Option<&Compaction>) -> String {
    let start: &[&str] = match previous {
        None => &["You MUST summarize the conversation above into a structured summary that will be given to another \
                   agent to resume the work."],
        Some(_) => &[
            "Update the existing checkpoint in the conversation above into one consolidated summary.",
            "Newer history always takes precedence over the existing checkpoint. Preserve previous information unless \
             newer history clearly contradicts, supersedes, resolves, or makes it stale. If something is no longer \
             relevant to continuing the work, you may remove it.",
            "Incorporate newer requirements, decisions, progress, and context. Reconcile Work State and Next Move: \
             move completed work out of Active, remove resolved blockers and answered questions, and preserve \
             unresolved or pending work.",
            "Return only the updated Markdown sections. Do not reproduce the `<conversation-checkpoint>`, \
             `<summary>`, `<recent-context>`, `<subagents>`, or `<background-work>` wrapper tags from the previous \
             checkpoint.",
        ],
    };
    let rest = [
        "Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant \
         was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and \
         environment details like this session's ID. The next agent receives current versions of all of these separately.",
        TEMPLATE.trim_end(),
        RULES.trim_end(),
        "Do not continue the task or call tools.",
        "Return only the structured summary in the requested format. Do not include a preamble, explanation, or other \
         commentary.",
    ];
    start.iter().chain(&rest).copied().collect::<Vec<_>>().join("\n\n")
}

/// How much of an exchange is left.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
enum Level {
    Whole,
    ShortOutput,
    NoOutput,
    /// Only what the user said.
    User,
    Nothing,
}

const LEVELS: [Level; 5] = [Level::Whole, Level::ShortOutput, Level::NoOutput, Level::User, Level::Nothing];

/// The conversation as text of at most `room` tokens. All exchanges reach a level before the first one goes on to the
/// next, the oldest first. The latest is never left out. Nothing if it does not fit like that.
fn transcript(history: &[(String, Message)], older: &[(String, Message)], room: u64) -> Option<String> {
    // The recent messages of the last summary are the oldest exchange. They are short enough already.
    let recent = previous(history).map(Compaction::recent).filter(|recent| !recent.is_empty());
    let recent = recent.map(|recent| LEVELS.map(|level| if level < Level::Nothing { recent } else { "" }.to_owned()));
    let mut exchanges: Vec<Vec<&Message>> = vec![];
    for (_, message) in older.iter().skip(usize::from(previous(history).is_some())) {
        match exchanges.last_mut().filter(|_| !request::is_users(message)) {
            Some(exchange) => exchange.push(message),
            None => exchanges.push(vec![message]),
        }
    }
    let lines = |exchange: Vec<&Message>| {
        LEVELS.map(|level| exchange.iter().flat_map(|message| flat(message, level)).collect::<Vec<_>>().join("\n"))
    };
    let all: Vec<_> =
        recent.into_iter().chain(exchanges.into_iter().map(lines)).filter(|texts| !texts[0].is_empty()).collect();
    let note = |count: usize| match count {
        0 => String::new(),
        1 => "[1 older exchange omitted]\n\n".to_owned(),
        count => format!("[{count} older exchanges omitted]\n\n"),
    };
    let size = |text: &String| if text.is_empty() { 0 } else { estimate::text(text) + 1 };
    let newest = all.len().checked_sub(1)?;
    let room = room.checked_sub(previous_size(history) + estimate::text(&note(all.len())))?;
    let mut levels = vec![0; all.len()];
    let mut total: u64 = all.iter().map(|texts| size(&texts[0])).sum();
    for level in 1..LEVELS.len() {
        for (index, texts) in all.iter().enumerate() {
            if total <= room {
                break;
            }
            if index == newest && texts[level].is_empty() {
                continue;
            }
            total = total - size(&texts[levels[index]]) + size(&texts[level]);
            levels[index] = level;
        }
    }
    if total > room {
        return None;
    }
    let left: Vec<_> = all.iter().zip(levels).map(|(texts, level)| texts[level].as_str()).collect();
    let omitted = left.iter().filter(|text| text.is_empty()).count();
    let left: Vec<_> = left.into_iter().filter(|text| !text.is_empty()).collect();
    Some(note(omitted) + &left.join("\n\n"))
}

/// The lines of one message.
fn flat(message: &Message, level: Level) -> Vec<String> {
    if level == Level::Nothing || matches!(message, Message::System { .. }) {
        return vec![];
    }
    let users = level == Level::User;
    let Message::Assistant(answer) = message else {
        let line = |piece: request::Piece| match piece {
            request::Piece::Text(text) if text.is_empty() => None,
            request::Piece::Text(text) => Some(format!("[User]: {}", if users { clip(&text) } else { text })),
            request::Piece::Media { mime, .. } => (!users).then(|| format!("[{mime} omitted]")),
        };
        return request::users_pieces(message).into_iter().filter_map(line).collect();
    };
    if users {
        return vec![];
    }
    let shorten = |text: String, from: Level| if level >= from { clip(&text) } else { text };
    let said = answer.content.iter().filter_map(|part| match part {
        Part::Text { text, .. } if !text.is_empty() => Some(format!("[Assistant]: {text}")),
        Part::Tool(tool) => {
            let input = match &tool.state {
                ToolState::Streaming { input } => input.clone(),
                ToolState::Running { input, .. }
                | ToolState::Completed { input, .. }
                | ToolState::Error { input, .. } => input.to_string(),
            };
            Some(format!("[Assistant tool call]: {}({})", tool.name, shorten(input, Level::NoOutput)))
        }
        _ => None,
    });
    let results = answer.content.iter().filter_map(|part| {
        let Part::Tool(tool) = part else { return None };
        let result = |label: &str, output: &[Content]| match level >= Level::NoOutput {
            true => format!("[{label} omitted]"),
            false => format!("[{label}]: {}", shorten(plain::content(output), Level::ShortOutput)),
        };
        match &tool.state {
            ToolState::Completed { content, .. } => Some(result("Tool result", content)),
            ToolState::Error { error, .. } => Some(result("Tool error", &[Content::text(&error.message)])),
            _ => None,
        }
    });
    said.chain(results).collect()
}

/// The start and the end of a long text.
fn clip(text: &str) -> String {
    let count = text.chars().count();
    if count <= EXCERPT {
        return text.to_owned();
    }
    let start: String = text.chars().take(EXCERPT / 2).collect();
    let end: String = text.chars().skip(count - EXCERPT / 2).collect();
    format!("{start}\n[… {} characters omitted …]\n{end}", count - EXCERPT)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn history(lines: &[(&str, &str)]) -> Vec<(String, Message)> {
        let message = |(index, (kind, text)): (usize, &(&str, &str))| {
            let value = match *kind {
                "assistant" => json!({
                    "type": "assistant", "time": {"created": 1}, "agent": "build",
                    "model": {"id": "m", "providerID": "p"}, "content": [{"type": "text", "text": text}],
                }),
                "compaction" => json!({
                    "type": "compaction", "status": "completed", "summary": text, "metadata": {"recent": "[User]: old"},
                }),
                kind => json!({"type": kind, "text": text}),
            };
            (index.to_string(), serde_json::from_value(value).unwrap())
        };
        lines.iter().enumerate().map(message).collect()
    }

    #[test]
    fn room_that_stays_free() {
        assert_eq!(ceiling(None, None), None);
        assert_eq!(ceiling(Some(200_000), None), Some(170_000));
        assert_eq!(ceiling(Some(64_000), None), Some(48_000));
        assert_eq!(ceiling(Some(20_000), None), Some(17_000));
        assert_eq!(ceiling(Some(100_000), Some(&Buffer::Tokens(1_000))), Some(99_000));
        assert_eq!(ceiling(Some(10_000), Some(&Buffer::Tokens(20_000))), Some(8_500));
    }

    #[test]
    fn what_is_kept() {
        let long = "x".repeat(400);
        assert_eq!(first_kept(&[], 100), None);
        assert_eq!(first_kept(&history(&[("system", "no")]), 100), None);
        assert_eq!(first_kept(&history(&[("user", "a"), ("assistant", "b")]), 100), Some(None));
        assert_eq!(first_kept(&history(&[("user", "a"), ("assistant", "b"), ("user", "c")]), 100), Some(Some(2)));
        assert_eq!(first_kept(&history(&[("user", &long), ("assistant", "b")]), 50), Some(Some(1)));
        assert_eq!(first_kept(&history(&[("user", "a"), ("assistant", &long)]), 50), Some(None));
        assert_eq!(first_kept(&history(&[("compaction", "s"), ("user", "a")]), 100), Some(Some(1)));
    }

    #[test]
    fn old_exchanges_are_shortened_first() {
        let long = "x".repeat(8_000);
        let all = history(&[("user", "one"), ("assistant", &long), ("user", "two"), ("assistant", "short")]);
        let text = transcript(&all, &all, u64::MAX).unwrap();
        assert!(text.starts_with("[User]: one\n[Assistant]: xxx") && text.ends_with("[User]: two\n[Assistant]: short"));
        assert_eq!(transcript(&all, &all, 40).unwrap(), "[User]: one\n\n[User]: two\n[Assistant]: short");
        // The answers go before the first question does.
        assert_eq!(transcript(&all, &all, 18).unwrap(), "[User]: one\n\n[User]: two");
        assert_eq!(transcript(&all, &all, 14).unwrap(), "[1 older exchange omitted]\n\n[User]: two");
        assert_eq!(transcript(&all, &all, 5), None);
        let all = history(&[("compaction", "s"), ("user", "new")]);
        assert_eq!(transcript(&all, &all, u64::MAX).unwrap(), "[User]: old\n\n[User]: new");
    }

    #[test]
    fn long_texts() {
        assert_eq!(clip("short"), "short");
        let text = clip(&"ä".repeat(2_500));
        assert!(text.contains("\n[… 500 characters omitted …]\n") && text.chars().count() < 2_100);
    }
}
