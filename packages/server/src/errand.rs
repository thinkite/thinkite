//! `thinkite run`: one task for the agent, without a server. It ends once nothing is left to do,
//! commands in the background and subagents included. Nobody can be asked anything meanwhile.

use std::collections::HashMap;
use std::io::{Read, Write, stdin, stdout};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, ValueEnum};
use rusqlite::{Connection, params};
use serde_json::{Value, from_value, json};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::broadcast::Receiver;
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::time::{Instant, MissedTickBehavior, interval, timeout};
use tokio_util::sync::CancellationToken;

use crate::Workshop;
use crate::claim;
use crate::config::settings::ModelChoice;
use crate::db::Database;
use crate::event::Event;
use crate::form::Settled;
use crate::id;
use crate::paths::Paths;
use crate::permission::Decision;
use crate::project::Location;
use crate::run::{Engine, Wanted};
use crate::session::{Model, Session, Sessions};

/// How often it looks for questions, and whether everything is done.
const GLANCE: Duration = Duration::from_millis(50);
/// How long a message may wait without anybody working before it counts as left alone.
const PATIENCE: Duration = Duration::from_secs(2);
/// How long the work may take to stop.
const FAREWELL: Duration = Duration::from_secs(5);

const NO_ANSWER: &str = "This non-interactive run cannot ask the user questions, so the question was cancelled. \
    Continue without an answer; make reasonable assumptions and state them.";
const NO_PERMISSION: &str = "This non-interactive run cannot ask the user for permission, so the request was \
    rejected. Continue without this action.";

/// Give the agent one task in this folder and print what it does.
///
/// Settings, accounts and sessions are those of thinkite, not of opencode.
#[derive(Parser)]
pub struct Errand {
    /// The task. Without it, the task is read from the standard input.
    message: Vec<String>,
    /// `provider/model` or `provider/model#variant`.
    #[arg(short, long)]
    model: Option<String>,
    /// Instead of the usual agent.
    #[arg(long)]
    agent: Option<String>,
    /// Go on with this session, or give a new one this ID.
    #[arg(short, long)]
    session: Option<String>,
    /// Go on with the latest session of this folder.
    #[arg(short = 'c', long = "continue", conflicts_with = "session")]
    go_on: bool,
    /// What a new session is called.
    #[arg(long)]
    title: Option<String>,
    /// Files that belong to the task.
    #[arg(short, long = "file")]
    files: Vec<PathBuf>,
    /// `default` prints the replies, and everything else to the standard error. `json` prints one event per line, like
    /// opencode.
    #[arg(long, value_enum, default_value = "default")]
    format: Format,
    /// Print what the model thinks as well.
    #[arg(long)]
    thinking: bool,
    /// Allow whatever is not forbidden. Otherwise, what would need a permission is refused.
    #[arg(long)]
    auto: bool,
    /// What opencode calls the only way there is here.
    #[arg(long, hide = true)]
    standalone: bool,
}

#[derive(Clone, Copy, PartialEq, ValueEnum)]
enum Format {
    Default,
    Json,
}

impl Errand {
    fn task(&self) -> Result<String> {
        let mut text = self.message.join(" ");
        if text.is_empty() {
            stdin().read_to_string(&mut text).context("cannot read the task")?;
        }
        if text.trim().is_empty() {
            bail!("there is no task");
        }
        Ok(text)
    }

    fn model(&self) -> Result<Option<Model>> {
        let Some(text) = &self.model else { return Ok(None) };
        let wrong = || format!("{text} is not a model. Write provider/model or provider/model#variant");
        let ModelChoice { provider, model, variant } =
            from_value(text.as_str().into()).map_err(|_| anyhow!(wrong()))?;
        Ok(Some(Model { id: model, provider, variant }))
    }

    /// The files as a client would name them.
    fn files(&self, here: &Path) -> Result<Vec<Value>> {
        let name = |file: &PathBuf| {
            let path = here.join(file);
            let uri = url::Url::from_file_path(&path).map_err(|()| anyhow!("{} is not a file", path.display()))?;
            Ok(json!({"uri": uri, "name": path.file_name().map(|name| name.to_string_lossy())}))
        };
        self.files.iter().map(name).collect()
    }

    async fn session(&self, sessions: &Sessions, here: &Location) -> Result<Session> {
        let mut id = self.session.clone();
        if self.go_on {
            let filter = json!({"directory": here.directory, "parentID": "null", "archived": "false"});
            let latest = sessions.list(from_value(filter)?, from_value(json!({"limit": "1"}))?).await?;
            id = latest.data.into_iter().next().map(|session| session.id);
        }
        let new = json!({"id": id, "title": self.title, "agent": self.agent, "model": self.model()?});
        let new = from_value(new).context("the session cannot have this ID, agent or model")?;
        // Returns the session unchanged if there is one with this ID.
        Ok(sessions.create(new, here.clone()).await?)
    }

    /// Changes a session that was there already.
    async fn choose(&self, sessions: &Sessions, session: &Session) -> Result<()> {
        if let Some(model) = self.model()? {
            sessions.select_model(session.id.clone(), model, None).await?;
        }
        if let Some(agent) = &self.agent {
            sessions.select_agent(session.id.clone(), from_value(agent.as_str().into())?, None).await?;
        }
        Ok(())
    }
}

/// Returns the exit code.
pub async fn run(errand: Errand) -> Result<i32> {
    let text = errand.task()?;
    let here = Location::new(std::env::current_dir()?);
    let files = errand.files(Path::new(&here.directory))?;
    let paths = Paths::from_env()?;
    std::fs::create_dir_all(&paths.tmp)?;
    std::fs::create_dir_all(&paths.data)?;
    let _claim = claim::run(&paths.database)?;
    let stop = CancellationToken::new();
    let Workshop { bus, db, sessions, engine, .. } = Workshop::open(&paths, &stop).await?;

    let begun = id::now();
    let session = errand.session(&sessions, &here).await?;
    if claim::is_served(&paths.database)? && is_claimed(&db, session.id.clone()).await? {
        bail!("the server is working on the session {}", session.id);
    }
    errand.choose(&sessions, &session).await?;
    let events = bus.subscribe();
    // Work of others that was cut off is left to a server.
    engine.begin(false).await?;
    let message = engine.send(&session.id, from_value(json!({"text": text, "files": files}))?).await?.id;

    let printer = Printer::new(&errand, session.id.clone());
    let mut watch = Watch {
        engine: engine.clone(),
        sessions,
        events,
        printer,
        session: session.id.clone(),
        message,
        begun,
        auto: errand.auto,
        is_delivered: false,
        failure: None,
        has_ended: false,
        shown: 0,
        waits: None,
    };
    let (mut terminate, mut interrupt) = (signal(SignalKind::terminate())?, signal(SignalKind::interrupt())?);
    let code = tokio::select! {
        done = watch.follow() => done.map(|()| None),
        _ = terminate.recv() => Ok(Some(143)),
        _ = interrupt.recv() => Ok(Some(130)),
    };
    if !matches!(code, Ok(None)) {
        let _ = timeout(FAREWELL, call_off(&engine, &session.id)).await;
    }
    stop.cancel();
    engine.close().await;
    db.close().await;
    Ok(match (code?, watch.failure) {
        (Some(signal), _) => signal,
        (None, None) => 0,
        (None, Some(error)) => {
            watch.printer.failure(error);
            1
        }
    })
}

/// Whether somebody works on the session, or was cut off.
async fn is_claimed(db: &Database, session: String) -> crate::error::Result<bool> {
    let query = "SELECT time_suspended IS NOT NULL FROM session_v2 WHERE id = ?1";
    db.read(move |db| Ok(db.query_row(query, [session], |row| row.get(0))?)).await
}

/// Ends the work and everything beside it.
async fn call_off(engine: &Arc<Engine>, session: &str) -> crate::error::Result<()> {
    engine.interrupt(session, false).await?;
    for job in engine.jobs(Wanted::default()).await? {
        engine.cancel_job(job["id"].as_str().unwrap_or_default(), true).await?;
    }
    engine.wait(session).await
}

struct Watch {
    engine: Arc<Engine>,
    sessions: Arc<Sessions>,
    events: Receiver<Event>,
    printer: Printer,
    session: String,
    /// The one with the task.
    message: String,
    begun: i64,
    auto: bool,
    is_delivered: bool,
    has_ended: bool,
    /// The first thing that went wrong.
    failure: Option<Value>,
    /// How many jobs it said it waits for.
    shown: i64,
    /// Since when a message waits and nobody works.
    waits: Option<Instant>,
}

impl Watch {
    /// Returns when nothing is left to do.
    async fn follow(&mut self) -> Result<()> {
        let mut glance = interval(GLANCE);
        glance.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                event = self.events.recv() => match event {
                    Ok(event) => self.see(&event),
                    Err(RecvError::Lagged(count)) => self.lose(count),
                    Err(RecvError::Closed) => bail!("the agent is gone"),
                },
                _ = glance.tick() => {
                    self.answer().await?;
                    if self.is_over().await? {
                        // Whatever happened was told before the work counted as over.
                        self.catch_up();
                        if self.failure.is_none() && !self.has_ended {
                            self.failure = Some(json!({"type": "unknown", "message": "The task was not worked on"}));
                        }
                        return Ok(());
                    }
                }
            }
        }
    }

    fn catch_up(&mut self) {
        loop {
            match self.events.try_recv() {
                Ok(event) => self.see(&event),
                Err(TryRecvError::Lagged(count)) => self.lose(count),
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
            }
        }
    }

    fn lose(&mut self, count: u64) {
        tracing::warn!(count, "the output was read too slowly, so some of it is missing");
        // One of them may have been the delivery.
        self.is_delivered = true;
    }

    fn see(&mut self, event: &Event) {
        let data = &event.data;
        if data["sessionID"] != self.session.as_str() {
            return;
        }
        let failure = match event.kind.as_str() {
            "session.inbox.delivered" => {
                self.is_delivered |= data["inboxID"] == self.message.as_str();
                None
            }
            "session.execution.succeeded" => {
                self.has_ended |= self.is_delivered;
                None
            }
            "session.execution.failed" => Some(data["error"].clone()),
            "session.execution.interrupted" => {
                let reason = data["reason"].as_str().unwrap_or_default();
                Some(json!({"type": "aborted", "message": format!("Session interrupted: {reason}")}))
            }
            _ => None,
        };
        if self.failure.is_none() {
            self.failure = failure;
        }
        if self.is_delivered {
            self.printer.show(event);
        }
    }

    /// Nobody else can answer, so nothing may wait for it. Everything that is open belongs to this task.
    async fn answer(&mut self) -> Result<()> {
        for request in self.engine.permissions.open() {
            let (decision, why) = match self.auto {
                true => (Decision::Once, None),
                false => {
                    let resources = request.resources.join(", ");
                    eprintln!("! not allowed without --auto: {} ({resources})", request.action);
                    (Decision::Reject, Some(NO_PERMISSION.to_owned()))
                }
            };
            // Whoever asked may be gone by now.
            let _ = self.engine.permissions.reply(&request.session, &request.id, decision, why).await;
        }
        for form in self.engine.forms.list(None, None) {
            eprintln!("! nobody can answer: {}", form.title);
            let _ = self.engine.forms.reply(&form.session, &form.id, Settled::Dismissed(Some(NO_ANSWER.to_owned())));
        }
        Ok(())
    }

    /// Work goes from the jobs to the inbox and from there to the agent, so looking in this order misses nothing.
    async fn is_over(&mut self) -> Result<bool> {
        if self.is_busy() {
            self.waits = None;
            return Ok(false);
        }
        let (family, begun) = (self.sessions.family(&self.session).await?, self.begun);
        let (jobs, waiting) = self.engine.db.read(move |db| left(db, &family, begun)).await?;
        if jobs > 0 {
            if jobs != self.shown {
                self.printer.waiting(jobs);
                self.shown = jobs;
            }
            return Ok(false);
        }
        if self.is_busy() {
            return Ok(false);
        }
        // Some messages wait until the user goes on, which does not happen here.
        Ok(!waiting || self.waits.get_or_insert_with(Instant::now).elapsed() > PATIENCE)
    }

    fn is_busy(&self) -> bool {
        self.engine.active().as_object().is_some_and(|active| !active.is_empty())
    }
}

/// How many jobs of these sessions are not over, and whether a message waits. A job counts until its result waits.
fn left(db: &Connection, family: &[String], begun: i64) -> crate::error::Result<(i64, bool)> {
    let (mut jobs, mut waiting) = (0, false);
    for session in family {
        let query = "SELECT count(*) FROM job WHERE session_id = ?1 AND time_created >= ?2";
        jobs += db.prepare_cached(query)?.query_row(params![session, begun], |row| row.get::<_, i64>(0))?;
        waiting |= db.prepare_cached("SELECT 1 FROM session_inbox WHERE session_id = ?1")?.exists([session])?;
    }
    Ok((jobs, waiting))
}

/// Prints the events of one session in the way of `opencode run`.
struct Printer {
    session: String,
    is_json: bool,
    thinking: bool,
    /// Where texts, thoughts and calls began that are not over yet.
    begun: HashMap<String, Begun>,
    /// The step that was announced last. When a request is repeated, it begins again.
    step: String,
}

#[derive(Default)]
struct Begun {
    id: String,
    time: i64,
    name: String,
    input: Value,
}

impl Printer {
    fn new(errand: &Errand, session: String) -> Self {
        let (is_json, thinking) = (errand.format == Format::Json, errand.thinking);
        Self { session, is_json, thinking, begun: HashMap::new(), step: String::new() }
    }

    fn show(&mut self, event: &Event) {
        let (data, time) = (&event.data, event.created);
        let text = |name: &str| data[name].as_str().unwrap_or_default().to_owned();
        let message = text("assistantMessageID");
        let id = event.id.replacen("evt", "prt", 1);
        let key = |kind: &str| format!("{kind} {message} {} {}", data["ordinal"], data["id"]);
        let begin = |name: String| Begun { id: id.clone(), time, name, input: json!({}) };
        let part = |kind: &str, id: &str, more: Value| {
            let mut part = json!({"id": id, "sessionID": self.session, "messageID": message, "type": kind});
            for (key, value) in more.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null()) {
                part[key] = value.clone();
            }
            json!({"part": part})
        };
        match event.kind.as_str() {
            "session.step.started" if self.step != message => {
                let part = part("step-start", &id, json!({"snapshot": data["snapshot"]}));
                self.print("step_start", time, part);
                self.step = message;
            }
            "session.step.ended" => {
                let more = json!({
                    "reason": data["finish"], "snapshot": data["snapshot"], "cost": data["cost"],
                    "tokens": data["tokens"],
                });
                self.print("step_finish", time, part("step-finish", &id, more));
            }
            "session.text.started" => drop(self.begun.insert(key("text"), begin(String::new()))),
            "session.reasoning.started" => drop(self.begun.insert(key("reasoning"), begin(String::new()))),
            "session.text.ended" | "session.reasoning.ended" => {
                let kind = if event.kind == "session.text.ended" { "text" } else { "reasoning" };
                let begun = self.begun.remove(&key(kind)).unwrap_or_else(|| begin(String::new()));
                let said = text("text");
                if kind == "reasoning" && !self.thinking || said.is_empty() {
                    return;
                }
                let more = json!({
                    "text": said, "metadata": data["native"], "time": {"start": begun.time, "end": time},
                });
                let part = part(kind, &begun.id, more);
                self.print(kind, time, part);
                match (self.is_json, kind) {
                    (true, _) => {}
                    (false, "text") => say(said.trim()),
                    (false, _) => eprintln!("Thinking: {}", said.trim()),
                }
            }
            "session.tool.input.started" => drop(self.begun.insert(key("tool"), begin(text("name")))),
            "session.tool.called" => {
                let call = self.begun.entry(key("tool")).or_insert_with(|| begin("tool".to_owned()));
                call.input = data["input"].clone();
            }
            "session.tool.success" | "session.tool.failed" => {
                let call = self.begun.remove(&key("tool")).unwrap_or_else(|| begin("tool".to_owned()));
                let error = data["error"]["message"].as_str();
                let state = match error {
                    None => json!({
                        "status": "completed", "input": call.input, "output": output(&call.name, &data["content"]),
                        "title": call.name, "metadata": {"metadata": data["metadata"], "content": data["content"]},
                        "time": {"start": call.time, "end": time},
                    }),
                    Some(error) => json!({
                        "status": "error", "input": call.input, "error": error,
                        "metadata": {"metadata": data["metadata"], "content": data["content"]},
                        "time": {"start": call.time, "end": time},
                    }),
                };
                let mut part = part("tool", data["id"].as_str().unwrap_or_default(), Value::Null);
                part["part"]["partID"] = call.id.into();
                part["part"]["tool"] = call.name.as_str().into();
                part["part"]["state"] = state;
                self.print("tool_use", time, part);
                if !self.is_json {
                    let input: String = call.input.to_string().chars().take(200).collect();
                    eprintln!("{} {} {input}", if error.is_some() { "✗" } else { "→" }, call.name);
                }
            }
            "session.retry.scheduled" => {
                let retry = json!({
                    "messageID": message, "attempt": data["attempt"], "nextRetryAt": data["at"], "error": data["error"],
                });
                self.print("retry", time, retry);
                if !self.is_json {
                    eprintln!("! trying again: {}", data["error"]["message"].as_str().unwrap_or_default());
                }
            }
            _ => {}
        }
    }

    fn waiting(&self, jobs: i64) {
        self.print("background_wait", id::now(), json!({"count": jobs}));
        if !self.is_json {
            eprintln!("waiting for {jobs} in the background");
        }
    }

    fn failure(&self, error: Value) {
        if !self.is_json {
            eprintln!("Error: {}", error["message"].as_str().unwrap_or_default());
        }
        self.print("error", id::now(), json!({"error": error}));
    }

    /// One line, if somebody wants lines.
    fn print(&self, kind: &str, time: i64, more: Value) {
        if !self.is_json {
            return;
        }
        let mut line = json!({"type": kind, "timestamp": time, "sessionID": self.session});
        for (key, value) in more.as_object().into_iter().flatten() {
            line[key] = value.clone();
        }
        say(&line.to_string());
    }
}

/// Nobody may be left to read it, which is no reason to stop working.
fn say(line: &str) {
    let _ = writeln!(stdout().lock(), "{line}");
}

/// What a tool gave back, as text. After its output, a command also has words for the model only.
fn output(tool: &str, content: &Value) -> String {
    let mut texts = content.as_array().into_iter().flatten().filter_map(|part| part["text"].as_str());
    match tool {
        "shell" => texts.next().unwrap_or_default().to_owned(),
        _ => texts.collect::<Vec<_>>().join("\n"),
    }
}
