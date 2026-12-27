//! Runs a script that uses the other tools.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::prelude::BASE64_STANDARD;
use futures_util::future::BoxFuture;
use futures_util::stream::FuturesUnordered;
use futures_util::{FutureExt, StreamExt};
use psychoscript::{HostError, HostValue};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::web::site;
use super::{Call, Failure, INTERRUPTED, Output, Target, Tool, diff};
use crate::permission::{Refusal, Wish};
use crate::script::book::{Book, Picture, Status};
use crate::script::report::report;
use crate::script::{Callee, Reply, Script, Wanted, World, fetch, thrown};
use crate::session::Effect;
use crate::session::message::{Content, Problem};

/// How often clients hear what a script is doing.
const PACE: Duration = Duration::from_millis(100);
/// How many of the pictures that the model did not see are listed.
const LISTED: usize = 10;

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    code: String,
}

pub struct Execute;

/// A call that is on its way.
struct Running {
    row: usize,
    reply: oneshot::Sender<Reply>,
    result: Result<Reply, ()>,
}

#[async_trait]
impl Tool for Execute {
    fn name(&self) -> &'static str {
        "execute"
    }

    fn patience(&self) -> Duration {
        Duration::from_secs(8)
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { code } = call.arguments(self.name(), input)?;
        let script = match Script::read(&code) {
            Ok(script) => script,
            Err(problem) => return Ok(Output::text(problem).with("toolCalls", json!([])).with("error", true)),
        };
        let book = Arc::new(Book::default());
        let (calls, mut wanted) = mpsc::unbounded_channel();
        let world = World::new(call.turn, call.offered, book.clone(), calls);
        let mut program = Box::pin(script.start(&call.turn.log.session, world).run_async());
        // Ends the calls that are still on their way when the script is over.
        let over = call.stop.child_token();
        let mut running: FuturesUnordered<BoxFuture<Running>> = FuturesUnordered::new();
        let mut told: Option<Instant> = None;
        let mut is_waiting = false;
        let outcome = loop {
            let pause = told.map_or_else(Instant::now, |told| told + PACE);
            tokio::select! {
                biased;
                () = call.stop.cancelled() => break None,
                outcome = &mut program => break outcome.ok(),
                Some(wanted) = wanted.recv() => running.push(make(call, wanted, &book, &over).boxed()),
                Some(done) = running.next(), if !running.is_empty() => settle(done, &book),
                () = book.changed.notified(), if !is_waiting => is_waiting = true,
                () = tokio::time::sleep_until(pause), if is_waiting => {
                    call.progress(book.metadata()).await?;
                    (told, is_waiting) = (Some(Instant::now()), false);
                }
            }
        };
        drop(program);
        over.cancel();
        while let Some(done) = running.next().await {
            settle(done, &book);
        }
        book.close();
        let Some(outcome) = outcome else {
            if !book.rows().is_empty() {
                call.progress(book.metadata()).await?;
            }
            return Err(Problem::aborted(INTERRUPTED).into());
        };
        let (pictures, others) = book.pictures();
        let parts = [report(&outcome, &book.rows()), put_aside(call, others).await];
        let mut content =
            vec![Content::text(parts.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n"))];
        content.extend(pictures);
        let output = Output { content, metadata: book.metadata(), ..Output::default() };
        Ok(if outcome.result.is_err() { output.with("error", true) } else { output })
    }
}

/// Saves the pictures that the script did not show, because some cannot be made again. Returns where they are.
async fn put_aside(call: &Call<'_>, pictures: Vec<(usize, Picture)>) -> String {
    let limits = &call.turn.engine.tools.limits;
    let mut lines = vec![];
    for (number, picture) in &pictures {
        let ending = mime_guess::get_mime_extensions_str(picture.mime()).and_then(|endings| endings.first());
        let Ok(bytes) = BASE64_STANDARD.decode(picture.data()) else { continue };
        let place = match limits.keep(&bytes, ending.copied()).await {
            Ok(file) => format!("saved to {}", file.display()),
            Err(error) => format!("could not be saved: {error}"),
        };
        lines.push(format!("[Picture {number} was not shown to you: {}, {place}]", picture.about()));
    }
    if lines.len() > LISTED {
        let more = lines.len() - LISTED;
        lines.truncate(LISTED);
        lines.push(format!("[{more} more pictures are in {}]", limits.folder.display()));
    }
    lines.join("\n")
}

fn settle(done: Running, book: &Book) {
    let Running { row, reply, result } = done;
    let Ok(result) = result else { return book.end(row, Status::Interrupted) };
    book.end(row, if result.is_ok() { Status::Completed } else { Status::Error });
    // Nobody is there to hear it when the script is over.
    let _ = reply.send(result);
}

async fn make(call: &Call<'_>, wanted: Wanted, book: &Book, over: &CancellationToken) -> Running {
    let Wanted { callee, input, row, reply } = wanted;
    let nested = call.nested(over.child_token());
    let result = match callee {
        Callee::Fetch(request) => tokio::select! {
            result = get(&nested, request, input) => Ok(result),
            () = over.cancelled() => Err(()),
        },
        Callee::Own(name) => match call.turn.engine.tools.own(call.offered, &name) {
            Some((target, schema)) => run(&nested, &name, target, schema, input, row, book).await,
            None => Ok(Err(thrown(format!("Unknown tool '{name}'.")))),
        },
        Callee::Scripted(tool) => {
            let (schema, name) = (tool.schema(), tool.name());
            run(&nested, &name, Target::Scripted(tool), schema, input, row, book).await
        }
    };
    Running { row, reply, result }
}

/// Runs a tool for a script. An error means that it was interrupted.
async fn run(
    call: &Call<'_>,
    name: &str,
    target: Target<'_>,
    schema: Value,
    input: Value,
    row: usize,
    book: &Book,
) -> Result<Reply, ()> {
    let is_own = matches!(target, Target::Own(_));
    let result = call.turn.engine.tools.perform(&target, &schema, call, input.clone()).await;
    let output = match result {
        Ok(output) => output,
        Err(_) if call.stop.is_cancelled() => return Err(()),
        // The user may refuse something that the script can do without, so it goes on.
        Err(failure) => return Ok(Err(thrown(failure.problem.message))),
    };
    let here = &call.turn.log.location;
    output.after.into_iter().for_each(|event| call.turn.engine.bus.publish(event.at(here.clone())));
    if is_own {
        changes(name, &input, &output.content, output.metadata.get("files"))
            .into_iter()
            .for_each(|file| book.change(file));
    }
    let mut value = output.value.unwrap_or_else(|| {
        let texts = output.content.iter().filter_map(|part| match part {
            Content::Text { text } => Some(text.as_str()),
            Content::File { .. } => None,
        });
        let text = texts.collect::<Vec<_>>().join("\n");
        if text.is_empty() { Value::Null } else { text.into() }
    });
    book.describe(row, &input, &output.metadata);
    let notes = book.keep(output.content).join("\n");
    // Data keeps its form. Its pictures are mentioned when the script is over.
    match &mut value {
        _ if notes.is_empty() => {}
        Value::Null => value = notes.into(),
        Value::String(text) => *text = format!("{text}\n{notes}"),
        _ => {}
    }
    Ok(Ok(HostValue::from_json(&value)))
}

/// The files that a call changed.
fn changes(tool: &str, input: &Value, content: &[Content], files: Option<&Value>) -> Vec<Value> {
    match (tool, content) {
        ("edit", _) => {
            let files = files.and_then(Value::as_array).into_iter().flatten().cloned();
            files
                .map(|mut file| {
                    if file.get("status").is_none() {
                        file["status"] = "modified".into();
                    }
                    file
                })
                .collect()
        }
        ("write", [Content::Text { text }]) => {
            let Some((done, name)) = text.split_once(" file successfully: ") else { return vec![] };
            if done != "Created" {
                // How much changed is not known any more.
                return vec![json!({"file": name, "status": "modified"})];
            }
            let mut file = diff::of(name, "", input["content"].as_str().unwrap_or_default());
            file["status"] = "added".into();
            vec![file]
        }
        _ => vec![],
    }
}

/// `fetch` in a script.
async fn get(call: &Call<'_>, request: fetch::Request, shown: Value) -> Reply {
    let ready = request.check()?;
    let engine = &call.turn.engine;
    let error = |message: String| HostValue::from(HostError::new(message));
    let wish = |url: &str, save: Vec<String>| Wish {
        action: "webfetch",
        resources: vec![url.to_owned()],
        save,
        metadata: Some(shown.clone()),
    };
    let answer = engine.permissions.ask(&call.asker, wish(&ready.address, site(&ready.address))).await;
    match answer.map_err(|problem| error(problem.to_string()))? {
        Ok(()) => {}
        Err(Refusal::Rejected(why)) => {
            return Err(error(format!("The user rejected fetching {}: {why}", ready.address)));
        }
        Err(Refusal::Forbidden(_)) => return Err(error("Permission denied: webfetch".to_owned())),
        Err(Refusal::Declined) => return Err(error(String::new())),
        Err(Refusal::Cancelled) => return Err(error(INTERRUPTED.to_owned())),
    }
    let allows = |url: String| {
        let wish = wish(&url, vec![]);
        async move {
            let effect = engine.permissions.judge(&call.asker, &wish).await;
            match effect.map_err(|problem| problem.to_string())? {
                Effect::Deny => Err("Permission denied: webfetch".to_owned()),
                _ => Ok(()),
            }
        }
        .boxed()
    };
    ready.send(&engine.web, allows).await
}
