//! One request to the model and the tools it calls.

use std::collections::HashSet;
use std::pin::Pin;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::future::Future;
use futures_util::stream::FuturesUnordered;
use indexmap::IndexMap;
use opencode_ai as ai;
use opencode_ai::StreamEvent;
use serde_json::json;
use tokio::time::{Instant, sleep, sleep_until};
use tokio_util::sync::CancellationToken;

use super::compaction::{self, Cause, Context};
use super::limits::Sent;
use super::{End, MAX_NUDGES, SILENT, TOO_LONG, Turn, instructions, request, sight};
use crate::error::Result;
use crate::id;
use crate::model::failure::{Patience, may_pass, problem};
use crate::model::{Chosen, Missing};
use crate::session::change::StepEnd;
use crate::session::message::{self, Content, Message, Native, Problem};
use crate::session::{Change, Tokens};
use crate::snapshot::Store;
use crate::tool::{Call, Definition, Failure, Output};

/// Small pieces of text are collected for this long before they are passed on.
const PACE: Duration = Duration::from_millis(100);
const NO_REASON: &str = "The provider response ended with an unknown finish reason.";
/// How much of a broken tool call the model gets to see again.
const EXCERPT: usize = 2048;

/// What to do after an answer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    /// The model has to see what its tools did.
    GoOn,
    Done,
}

/// How often in a row the model had to be pushed to go on.
#[derive(Debug, Default)]
pub struct Nudges {
    cut_off: u32,
    silent: u32,
}

/// How a single try went.
enum Try {
    Answered {
        reason: ai::FinishReason,
        called: bool,
        visible: bool,
    },
    /// The provider refused it, but may take something else. Nobody has been told of the answer yet.
    Refused {
        error: ai::AiError,
        begun: Box<Change>,
        sent: Sent,
        /// The request had thoughts in it that nobody has signed.
        unsigned: bool,
    },
    /// It failed in a way that may pass. A try that told nothing yet leaves its message for the next one.
    Again {
        error: ai::AiError,
        message: Option<String>,
    },
}

/// The model that the session, or else its agent, wants.
pub fn model(turn: &Turn) -> Result<Chosen, End> {
    let wanted = turn.session.model.as_ref().or(turn.agent.model.as_ref());
    let unavailable = |missing: Missing| End::Failed(Problem::new("provider.no-route", missing.to_string()));
    turn.catalog.choose(wanted).map_err(unavailable)
}

pub async fn run(turn: &Turn, number: u32, nudges: &mut Nudges) -> Result<Outcome, End> {
    let mut model = model(turn)?;
    let tools = turn.engine.definitions(turn, &model);
    let last = turn.agent.steps.is_some_and(|steps| number >= steps);
    let mut patience = Patience::default();
    let mut message = None;
    let mut may_shrink = 4;
    let mut may_compact = compaction::is_automatic(turn);
    let (reason, called, visible) = loop {
        let (system, history) = load(turn, &model).await?;
        let context = Context { turn, model: &model, tools: &tools, system: &system, history: &history };
        let size = context.estimate();
        if context.is_full(size) {
            compaction::run(&context, Cause::Full).await?;
            message = None;
            continue;
        }
        turn.engine.ahead.prepare(&context, size);
        let request = request::build(turn, &model, &tools, &system, &history, last);
        match attempt(turn, &model, &tools, request, message.take(), last).await? {
            Try::Answered { reason, called, visible } => break (reason, called, visible),
            Try::Refused { error, begun, sent, unsigned } => {
                let Change::StepStarted { message: same, .. } = &*begun else {
                    return Err(End::Failed(problem(&error)));
                };
                if may_shrink > 0 && turn.engine.limits.learn(&turn.log.session, &model, &error, &sent) {
                    may_shrink -= 1;
                    message = Some(same.clone());
                    continue;
                }
                if unsigned && matches!(error.reason(), ai::AiErrorReason::InvalidReasoning) {
                    turn.catalog.require_signatures(&model);
                    model = self::model(turn)?;
                    message = Some(same.clone());
                    continue;
                }
                let is_long =
                    matches!(error.reason(), ai::AiErrorReason::ContextOverflow | ai::AiErrorReason::PayloadTooLarge);
                if is_long && std::mem::take(&mut may_compact) {
                    match compaction::run(&context, Cause::Refused(size)).await {
                        Ok(()) => continue,
                        Err(End::Interrupted) => return Err(End::Interrupted),
                        // The session has been told about it.
                        Err(End::Failed(_)) => {}
                    }
                }
                let message = same.clone();
                turn.log.tell(*begun).await?;
                return fail(turn, message, problem(&error), true).await;
            }
            Try::Again { error, message: same } => {
                let id = match &same {
                    Some(id) => id.clone(),
                    None => latest(turn).await?,
                };
                let Some(wait) = patience.wait(&error, same.is_none()) else {
                    return fail(turn, id, problem(&error), same.is_some()).await;
                };
                let at = id::now() + wait.as_millis() as i64;
                let scheduled = Change::RetryScheduled {
                    message: id.clone(),
                    attempt: patience.attempt(),
                    at,
                    error: problem(&error),
                };
                turn.log.tell(scheduled).await?;
                tokio::select! {
                    () = sleep(wait) => {}
                    () = turn.stop.cancelled() => {
                        // An answer that broke off is closed already.
                        if same.is_some() {
                            let error = Some(Problem::aborted("Step interrupted"));
                            let end = StepEnd { message: id, error, ..StepEnd::default() };
                            turn.log.tell(Change::StepFailed(Box::new(end))).await?;
                        }
                        return Err(End::Interrupted);
                    }
                }
                message = same;
            }
        }
    };
    // A cut off answer counts even if its tools have run, or else a model that is cut off every time never ends.
    match reason {
        ai::FinishReason::Length => nudges.silent = 0,
        ai::FinishReason::Stop if !visible => nudges.cut_off = 0,
        _ => *nudges = Nudges::default(),
    }
    let called = called && !last;
    if called && reason != ai::FinishReason::Length {
        return Ok(Outcome::GoOn);
    }
    let (count, text, error) = match reason {
        ai::FinishReason::Length => (
            &mut nudges.cut_off,
            TOO_LONG,
            Problem::new("output-limit", "Response still truncated after two output token limit continuations"),
        ),
        ai::FinishReason::Stop if !visible => (
            &mut nudges.silent,
            SILENT,
            Problem::new("empty-response", "Response remained empty after two continuations"),
        ),
        _ => {
            // Now that the session rests, there is time for it.
            let (system, history) = load(turn, &model).await?;
            let context = Context { turn, model: &model, tools: &tools, system: &system, history: &history };
            turn.engine.ahead.prepare(&context, context.estimate());
            return Ok(Outcome::Done);
        }
    };
    *count += 1;
    if *count > MAX_NUDGES {
        return Err(End::Failed(error));
    }
    if called {
        return Ok(Outcome::GoOn);
    }
    turn.log.tell(Change::Synthetic { text: text.to_owned(), description: None, metadata: None }).await?;
    Ok(Outcome::GoOn)
}

/// The system prompt and the conversation as the model gets them.
async fn load(turn: &Turn, model: &Chosen) -> Result<(String, Vec<(String, Message)>)> {
    let (session, reader) = (turn.log.session.clone(), model.reader());
    let read = move |db: &_| Ok((instructions::system(db, &session)?, message::history(db, &session, &reader)?));
    turn.engine.db.read(read).await
}

async fn latest(turn: &Turn) -> Result<String> {
    let session = turn.log.session.clone();
    let found = turn.engine.db.read(move |db| message::latest_assistant(db, &session)).await?;
    Ok(found.map(|(id, _)| id).unwrap_or_default())
}

/// Gives up. A message that is still open is closed first.
async fn fail(turn: &Turn, message: String, error: Problem, open: bool) -> Result<Outcome, End> {
    if open {
        let id = message.clone();
        let answer = turn.engine.db.read(move |db| message::assistant(db, &id)).await?;
        let start = answer.and_then(|answer| answer.snapshot?.start);
        let (snapshot, files) = compare(turn, start.as_deref()).await;
        let end = StepEnd { message, error: Some(error.clone()), snapshot, files, ..StepEnd::default() };
        turn.log.tell(Change::StepFailed(Box::new(end))).await?;
    }
    Err(End::Failed(error))
}

fn store(turn: &Turn) -> Option<Store<'_>> {
    let repository = turn.repository.as_ref().filter(|_| turn.takes_snapshots())?;
    Some(turn.engine.snapshots.store(&turn.project.id, repository))
}

/// The files as they are now, and those that changed since `start`.
async fn compare(turn: &Turn, start: Option<&str>) -> (Option<String>, Option<Vec<String>>) {
    let Some(store) = store(turn) else { return (None, None) };
    let now = turn.engine.snapshots.take(&store).await;
    let files = match start.zip(now.as_deref()) {
        Some((start, now)) => Some(store.changed(start, now).await),
        None => None,
    };
    (now, files)
}

type Settled = (String, Result<Output, Failure>);
type Work<'a> = FuturesUnordered<Pin<Box<dyn Future<Output = Settled> + Send + 'a>>>;

/// A piece of the answer that is still being written.
struct Block {
    ordinal: u32,
    text: String,
}

/// The answer as it comes in.
struct Answer<'a> {
    turn: &'a Turn,
    model: &'a Chosen,
    message: String,
    started: bool,
    first_token: bool,
    texts: IndexMap<String, Block>,
    thoughts: IndexMap<String, Block>,
    counts: (u32, u32),
    /// Tool calls the model is still writing: the arguments so far, and whether they are told to be complete.
    inputs: IndexMap<String, (String, bool)>,
    /// Text that is collected but not passed on yet.
    pending: Option<Change>,
    flushed: Option<Instant>,
    called: bool,
    /// Tool calls that are complete.
    calls: HashSet<String>,
    /// The provider mixes things up, so nothing more of this answer can be trusted.
    broken: Option<Problem>,
    visible: bool,
    finish: Option<ai::FinishDetails>,
    usage: Option<ai::Usage>,
    /// What the provider says about the whole answer.
    native: Option<Native>,
}

async fn attempt(
    turn: &Turn,
    model: &Chosen,
    tools: &[Definition],
    mut request: ai::Request,
    message: Option<String>,
    last: bool,
) -> Result<Try, End> {
    let sent = sight::measure(&mut request.messages);
    let unsigned = request::is_unsigned(&request);
    // Tools that run together stop together.
    let stop = turn.stop.child_token();
    let snapshot = async {
        match store(turn) {
            Some(store) => turn.engine.snapshots.take(&store).await,
            None => None,
        }
    };
    let started = id::now();
    let first = async {
        let mut stream = turn.engine.client.stream(request).await?;
        let first = stream.next().await.transpose()?;
        Ok::<_, ai::AiError>((stream, first))
    };
    // Nothing if the user does not wait for the first word.
    let first = async {
        tokio::select! {
            biased;
            () = stop.cancelled() => None,
            first = first => Some(first),
        }
    };
    let (first, start) = tokio::join!(first, snapshot);
    if turn.engine.shutdown.is_cancelled() {
        return Err(End::Interrupted);
    }

    let mut answer = Answer {
        turn,
        model,
        message: message.unwrap_or_else(|| id::ascending("msg")),
        started: false,
        first_token: false,
        texts: IndexMap::new(),
        thoughts: IndexMap::new(),
        counts: (0, 0),
        inputs: IndexMap::new(),
        pending: None,
        flushed: None,
        called: false,
        calls: HashSet::new(),
        broken: None,
        visible: false,
        finish: None,
        usage: None,
        native: None,
    };
    let begun = Change::StepStarted {
        message: answer.message.clone(),
        agent: turn.agent.id.clone(),
        model: model.reference.clone(),
        account: model.account.clone(),
        snapshot: start.clone(),
        started,
    };
    let too_much = |error: &ai::AiError| {
        use ai::AiErrorReason::{ContextOverflow, InvalidReasoning, MediaLimit, PayloadTooLarge};
        matches!(error.reason(), ContextOverflow | PayloadTooLarge | MediaLimit | InvalidReasoning)
    };
    let first = match first {
        Some(Err(error)) if too_much(&error) => {
            return Ok(Try::Refused { error, begun: Box::new(begun), sent, unsigned });
        }
        first => first,
    };
    turn.log.tell(begun).await?;
    answer.started = true;

    let mut work: Work = FuturesUnordered::new();
    let mut failure = None;
    let mut declined = false;
    let unheard = first.is_none();
    match first {
        None => {}
        Some(Err(error)) => failure = Some(error),
        Some(Ok((mut stream, first))) => {
            let mut next = first;
            loop {
                if let Some(event) = next.take()
                    && let Some(call) = answer.take(event).await?
                {
                    // The provider goes on by itself after its own tools.
                    answer.called |= call.provider_executed != Some(true);
                    start_tool(turn, tools, &answer.message, call, &stop, last, &work);
                }
                if answer.broken.is_some() {
                    stop.cancel();
                    break;
                }
                let flush = answer.pending.is_some().then(|| answer.flushed.map_or_else(Instant::now, |at| at + PACE));
                tokio::select! {
                    biased;
                    () = stop.cancelled() => break,
                    // What has arrived already comes first, so that a quick tool does not overtake the answer.
                    event = stream.next() => match event {
                        Some(Ok(event)) => next = Some(event),
                        Some(Err(error)) => {
                            failure = Some(error);
                            break;
                        }
                        None => break,
                    },
                    Some(settled) = work.next(), if !work.is_empty() => {
                        declined |= settle(turn, &answer.message, settled, &stop).await?;
                    }
                    () = sleep_until(flush.unwrap_or_else(Instant::now)), if flush.is_some() => answer.flush().await?,
                }
            }
        }
    }
    let interrupted = stop.is_cancelled();
    if !unheard && failure.is_none() || answer.first_token {
        answer.close().await?;
        turn.log.tell(Change::Streamed { message: answer.message.clone() }).await?;
    }
    while let Some(mut settled) = work.next().await {
        if let (Some(problem), Err(failure)) = (&answer.broken, &mut settled.1) {
            failure.problem = problem.clone();
        }
        declined |= settle(turn, &answer.message, settled, &stop).await?;
    }
    answer.abandon(interrupted || stop.is_cancelled()).await?;

    if declined {
        turn.engine.call_off(&turn.log.session).await?;
    }
    let interrupted = declined || turn.stop.is_cancelled();
    let reason = answer.finish.as_ref().map(|finish| finish.reason);
    if failure.is_none() && reason == Some(ai::FinishReason::Unknown) {
        let reason = ai::AiErrorReason::Provider { problem: ai::ProviderProblem::IncompleteStream, retry_after: None };
        failure = Some(ai::AiError::new(reason, NO_REASON));
    }
    if let Some(error) = failure.take_if(|error| !interrupted && error.is_retryable() && !answer.first_token) {
        return Ok(Try::Again { error, message: Some(answer.message) });
    }
    let error = match &failure {
        _ if interrupted => Some(Problem::aborted("Step interrupted")),
        _ if answer.broken.is_some() => answer.broken.take(),
        Some(error) => Some(problem(error)),
        None if matches!(reason, None | Some(ai::FinishReason::Error)) => {
            Some(Problem::new("provider.invalid-output", NO_REASON))
        }
        None if reason == Some(ai::FinishReason::ContentFilter) => {
            Some(Problem::new("provider.content-filter", "The provider blocked the response."))
        }
        None => None,
    };
    let (snapshot, files) = compare(turn, start.as_deref()).await;
    let bill = answer.usage.as_ref().map(|usage| model.bill(Some(usage)));
    let (tokens, cost): (Option<Tokens>, Option<f64>) = bill.unzip();
    let finish = answer.finish.as_ref();
    let end = StepEnd {
        message: answer.message.clone(),
        finish: error.is_none().then(|| finish.map(|finish| name(finish.reason).to_owned())).flatten(),
        raw_finish: finish.and_then(|finish| finish.raw.clone()),
        native: answer.native.take(),
        error: error.clone(),
        cost,
        tokens,
        snapshot,
        files,
    };
    let change = if error.is_some() { Change::StepFailed(Box::new(end)) } else { Change::StepEnded(Box::new(end)) };
    turn.log.tell(change).await?;
    match (error, failure) {
        _ if interrupted => Err(End::Interrupted),
        (_, Some(error)) if may_pass(&error, answer.first_token) => Ok(Try::Again { error, message: None }),
        (Some(error), _) => Err(End::Failed(error)),
        (None, _) => Ok(Try::Answered {
            reason: reason.unwrap_or(ai::FinishReason::Stop),
            called: answer.called,
            visible: answer.visible,
        }),
    }
}

fn name(reason: ai::FinishReason) -> &'static str {
    match reason {
        ai::FinishReason::Stop => "stop",
        ai::FinishReason::Length => "length",
        ai::FinishReason::ToolCalls => "tool-calls",
        ai::FinishReason::ContentFilter => "content-filter",
        ai::FinishReason::Error => "error",
        _ => "unknown",
    }
}

/// Starts a tool. The provider has run its own tools already.
fn start_tool<'a>(
    turn: &'a Turn,
    tools: &'a [Definition],
    message: &str,
    event: ai::ToolCallEvent,
    stop: &CancellationToken,
    last: bool,
    work: &Work<'a>,
) {
    let ai::ToolCallEvent { id, name, input, provider_executed, .. } = event;
    if provider_executed == Some(true) {
        return;
    }
    let refuse = |text: String| {
        let id = id.clone();
        work.push(Box::pin(async move { (id, Err(Failure::new(text))) }));
    };
    if last {
        return refuse("Tools are disabled on the last step.".to_owned());
    }
    let Some(found) = turn.engine.tools.find(turn, tools, &name) else {
        return refuse(format!(
            "No tool named \"{name}\" is currently available. Please use a tool from the available tool list."
        ));
    };
    let call = Call::new(turn, tools, message.to_owned(), id.clone(), stop.clone());
    work.push(Box::pin(async move { (id, turn.engine.tools.run(found, &call, input).await) }));
}

impl Answer<'_> {
    async fn tell(&self, change: Change) -> Result<()> {
        self.turn.log.tell(change).await
    }

    /// Passes on what was collected.
    async fn flush(&mut self) -> Result<()> {
        if let Some(pending) = self.pending.take() {
            self.flushed = Some(Instant::now());
            self.tell(pending).await?;
        }
        Ok(())
    }

    /// Collects a piece of text. The first piece goes out at once.
    async fn collect(&mut self, change: Change) -> Result<()> {
        let joined = match (&mut self.pending, &change) {
            (Some(Change::TextDelta { ordinal, delta, .. }), Change::TextDelta { ordinal: same, delta: more, .. })
            | (
                Some(Change::ReasoningDelta { ordinal, delta, .. }),
                Change::ReasoningDelta { ordinal: same, delta: more, .. },
            ) if ordinal == same => {
                delta.push_str(more);
                true
            }
            _ => false,
        };
        if !joined {
            self.flush().await?;
            self.pending = Some(change);
        }
        if self.flushed.is_none_or(|at| at.elapsed() >= PACE) {
            self.flush().await?;
        }
        Ok(())
    }

    fn native(&self, native: Option<ai::NativeMetadata>) -> Option<Native> {
        native?.remove(self.model.handle.metadata_key()).filter(|native| !native.is_empty())
    }

    /// Writes down a piece of the answer. Returns a tool call once it is complete.
    async fn take(&mut self, event: StreamEvent) -> Result<Option<ai::ToolCallEvent>> {
        let message = self.message.clone();
        let is_answer = !matches!(
            event,
            StreamEvent::StepStart(_) | StreamEvent::StepFinish(_) | StreamEvent::Finish(_) | StreamEvent::Raw(_)
        );
        if is_answer && !self.first_token {
            self.first_token = true;
            self.tell(Change::FirstToken { message: message.clone() }).await?;
        }
        match event {
            StreamEvent::TextStart(start) => self.text(&start.id).await?,
            StreamEvent::TextDelta(piece) => {
                self.text(&piece.id).await?;
                self.visible |= !piece.text.trim().is_empty();
                let block = &mut self.texts[&piece.id];
                block.text.push_str(&piece.text);
                let ordinal = block.ordinal;
                self.collect(Change::TextDelta { message, ordinal, delta: piece.text }).await?;
            }
            StreamEvent::TextEnd(end) => {
                let native = self.native(end.native);
                self.end_text(&end.id, end.text, native).await?;
            }
            StreamEvent::ReasoningStart(start) => {
                let native = self.native(start.native);
                self.thought(&start.id, native).await?;
            }
            StreamEvent::ReasoningDelta(piece) => {
                self.thought(&piece.id, None).await?;
                let block = &mut self.thoughts[&piece.id];
                block.text.push_str(&piece.text);
                let ordinal = block.ordinal;
                self.collect(Change::ReasoningDelta { message, ordinal, delta: piece.text }).await?;
            }
            StreamEvent::ReasoningEnd(end) => {
                let native = self.native(end.native);
                self.end_thought(&end.id, end.text, native).await?;
            }
            StreamEvent::ToolInputStart(start) => {
                if !self.is_repeated(&start.id) {
                    self.input(&start.id, &start.name).await?;
                }
            }
            StreamEvent::ToolInputDelta(piece) => {
                self.input(&piece.id, &piece.name).await?;
                self.inputs[&piece.id].0.push_str(&piece.text);
            }
            StreamEvent::ToolInputEnd(end) => self.end_input(&end.id, None).await?,
            StreamEvent::ToolInputError(broken) => {
                self.input(&broken.id, &broken.name).await?;
                self.end_input(&broken.id, Some(&broken.raw)).await?;
                self.inputs.shift_remove(&broken.id);
                self.calls.insert(broken.id.clone());
                self.called = true;
                let text = "The tool input could not be parsed as JSON, so the call was not executed. Reissue the \
                            call with valid JSON arguments.";
                let error = Problem::new("tool.input-json", format!("{text}{}", excerpt(&broken.raw)));
                self.fail_input(broken.id, error).await?;
            }
            StreamEvent::ToolCall(mut call) => {
                self.visible = true;
                if self.is_repeated(&call.id) {
                    return Ok(None);
                }
                self.input(&call.id, &call.name).await?;
                self.end_input(&call.id, Some(&call.input.to_string())).await?;
                self.inputs.shift_remove(&call.id);
                self.calls.insert(call.id.clone());
                if !call.input.is_object() {
                    call.input = json!({"value": call.input});
                }
                let change = Change::ToolCalled {
                    message,
                    id: call.id.clone(),
                    input: call.input.clone(),
                    executed: call.provider_executed == Some(true),
                    native: self.native(call.native.take()),
                };
                self.tell(change).await?;
                return Ok(Some(call));
            }
            StreamEvent::ToolResult(result) => {
                let native = self.native(result.native);
                let (id, executed) = (result.id, true);
                self.tell(match result.result {
                    ai::ToolResultValue::Error { value, .. } => {
                        let error = Problem::new("tool.execution", value);
                        Change::ToolFailed { message, id, error, content: None, metadata: None, executed, native }
                    }
                    value => {
                        let native = match value {
                            ai::ToolResultValue::Json { .. } => {
                                let mut native = native.unwrap_or_default();
                                native.insert(request::JSON.to_owned(), true.into());
                                Some(native)
                            }
                            _ => native,
                        };
                        let content = contents(value);
                        Change::ToolSucceeded { message, id, content, metadata: None, executed, native }
                    }
                })
                .await?;
            }
            StreamEvent::StepFinish(step) => {
                self.finish = Some(step.finish);
                self.native = self.native(step.native).or(self.native.take());
                self.usage = step.usage.or(self.usage.take());
            }
            StreamEvent::Finish(end) => {
                self.finish = Some(end.finish);
                self.native = self.native(end.native).or(self.native.take());
                self.usage = end.usage.or(self.usage.take());
            }
            _ => {}
        }
        Ok(None)
    }

    async fn text(&mut self, id: &str) -> Result<()> {
        if self.texts.contains_key(id) {
            return Ok(());
        }
        self.flush().await?;
        let ordinal = self.counts.0;
        self.counts.0 += 1;
        self.texts.insert(id.to_owned(), Block { ordinal, text: String::new() });
        self.tell(Change::TextStarted { message: self.message.clone(), ordinal }).await
    }

    async fn end_text(&mut self, id: &str, text: Option<String>, native: Option<Native>) -> Result<()> {
        let Some(block) = self.texts.shift_remove(id) else { return Ok(()) };
        self.flush().await?;
        let (message, ordinal) = (self.message.clone(), block.ordinal);
        self.tell(Change::TextEnded { message, ordinal, text: text.unwrap_or(block.text), native }).await
    }

    async fn thought(&mut self, id: &str, native: Option<Native>) -> Result<()> {
        if self.thoughts.contains_key(id) {
            return Ok(());
        }
        self.flush().await?;
        let ordinal = self.counts.1;
        self.counts.1 += 1;
        self.thoughts.insert(id.to_owned(), Block { ordinal, text: String::new() });
        self.tell(Change::ReasoningStarted { message: self.message.clone(), ordinal, native }).await
    }

    async fn end_thought(&mut self, id: &str, text: Option<String>, native: Option<Native>) -> Result<()> {
        let Some(block) = self.thoughts.shift_remove(id) else { return Ok(()) };
        self.flush().await?;
        let (message, ordinal) = (self.message.clone(), block.ordinal);
        self.tell(Change::ReasoningEnded { message, ordinal, text: text.unwrap_or(block.text), native }).await
    }

    /// Running a call twice could do harm, and its result would belong to nobody.
    fn is_repeated(&mut self, id: &str) -> bool {
        let is_repeated = self.calls.contains(id);
        if is_repeated {
            self.broken = Some(Problem::new("unknown", format!("Duplicate tool input start: {id}")));
        }
        is_repeated
    }

    async fn input(&mut self, id: &str, name: &str) -> Result<()> {
        if self.inputs.contains_key(id) {
            return Ok(());
        }
        self.flush().await?;
        self.inputs.insert(id.to_owned(), (String::new(), false));
        let (message, id, name) = (self.message.clone(), id.to_owned(), name.to_owned());
        self.tell(Change::ToolInputStarted { message, id, name }).await
    }

    /// The arguments are complete. `whole` is used when they did not come piece by piece.
    async fn end_input(&mut self, id: &str, whole: Option<&str>) -> Result<()> {
        let Some((text, ended)) = self.inputs.get_mut(id) else { return Ok(()) };
        if std::mem::replace(ended, true) {
            return Ok(());
        }
        let text = if text.is_empty() { whole.unwrap_or_default().to_owned() } else { text.clone() };
        self.flush().await?;
        self.tell(Change::ToolInputEnded { message: self.message.clone(), id: id.to_owned(), text }).await
    }

    async fn fail_input(&self, id: String, error: Problem) -> Result<()> {
        let message = self.message.clone();
        let (content, metadata, native) = (None, None, None);
        self.tell(Change::ToolFailed { message, id, error, content, metadata, executed: false, native }).await
    }

    /// Ends what the model has not ended itself.
    async fn close(&mut self) -> Result<()> {
        while let Some(id) = self.thoughts.keys().next().cloned() {
            self.end_thought(&id, None, None).await?;
        }
        while let Some(id) = self.texts.keys().next().cloned() {
            self.end_text(&id, None, None).await?;
        }
        self.flush().await
    }

    /// Gives up tool calls that were never completed.
    async fn abandon(&mut self, interrupted: bool) -> Result<()> {
        let cut_off = self.finish.as_ref().is_some_and(|finish| finish.reason == ai::FinishReason::Length);
        for (id, (text, _)) in std::mem::take(&mut self.inputs) {
            let error = if interrupted {
                Problem::aborted("Tool execution interrupted")
            } else {
                self.called = true;
                let reason = match cut_off {
                    true => {
                        "The tool call was not executed because the output token limit (stop reason: length) was \
                         reached before you could complete the arguments. Break large payloads into smaller tool calls \
                         and reissue the call with complete arguments."
                    }
                    false => {
                        "Tool call arguments were not completed and were not executed. Reissue the call with complete \
                         arguments."
                    }
                };
                Problem::new("tool.input-incomplete", format!("{reason}{}", excerpt(&text)))
            };
            self.fail_input(id, error).await?;
        }
        Ok(())
    }
}

fn excerpt(raw: &str) -> String {
    let count = raw.chars().count();
    if count == 0 {
        return String::new();
    }
    let shown: String = raw.chars().take(EXCERPT).collect();
    let rest = if count > EXCERPT { "\n[truncated]" } else { "" };
    format!("\n\nInput excerpt (first {} of {count} characters):\n{shown}{rest}", count.min(EXCERPT))
}

fn contents(value: ai::ToolResultValue) -> Vec<Content> {
    match value {
        ai::ToolResultValue::Text { value, .. } => vec![Content::text(value)],
        ai::ToolResultValue::Content { value, .. } => {
            let part = |part| match part {
                ai::ToolResultContentPart::Text { text } => Content::text(text),
                ai::ToolResultContentPart::File { uri, data, mime, filename } => Content::File {
                    uri: uri.unwrap_or_else(|| format!("data:{mime};base64,{}", data.unwrap_or_default())),
                    mime,
                    name: filename,
                },
            };
            value.into_iter().map(part).collect()
        }
        ai::ToolResultValue::Json { value, .. } => vec![Content::text(value.to_string())],
        _ => vec![],
    }
}

/// Tells how a tool went. Returns whether the user wants the work to stop here.
async fn settle(turn: &Turn, message: &str, settled: Settled, stop: &CancellationToken) -> Result<bool> {
    let (id, result) = settled;
    let message = message.to_owned();
    let mut declined = false;
    let mut after = vec![];
    let change = match result {
        Ok(output) => {
            after = output.after;
            let (content, metadata) = (output.content, Some(output.metadata).filter(|metadata| !metadata.is_empty()));
            Change::ToolSucceeded { message, id, content, metadata, executed: false, native: None }
        }
        Err(failure) => {
            declined = failure.declined;
            let metadata = Some(failure.metadata).filter(|metadata| !metadata.is_empty());
            let content = Some(failure.content).filter(|content| !content.is_empty());
            Change::ToolFailed { message, id, error: failure.problem, content, metadata, executed: false, native: None }
        }
    };
    if declined {
        stop.cancel();
    }
    let log = turn.log.clone();
    turn.engine
        .db
        .write(move |write| {
            log.record(write, change)?;
            after.into_iter().for_each(|event| write.announce(event.at(log.location.clone())));
            Ok(declined)
        })
        .await
}
