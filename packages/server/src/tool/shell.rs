//! Runs a command for the model.

use std::path::PathBuf;
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{Kind, Target, outside};
use super::output::Room;
use super::{Call, Failure, Output, Tool, fields};
use crate::id;
use crate::job::Job;
use crate::permission::Wish;
use crate::script::book::head;
use crate::session::message::{Content, Problem};
use crate::shell::ending::{Ending, capture, capture_up_to};
use crate::shell::parse::{Place, Script, parse};
use crate::shell::scan::Opaque;
use crate::shell::{Info, Running, Start, Status};

const TIMEOUT: Duration = Duration::from_secs(2 * 60);
const MAX_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How much a script gets of what a command prints.
const SCRIPT_BYTES: usize = 1024 * 1024;
/// How long the user waits at most for a command that does not want to stop.
const STOPPING: Duration = Duration::from_millis(500);

const BACKGROUND: &str = "You will be notified automatically when the command finishes. The notification will include \
    the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the \
    final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful \
    work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while \
    waiting for the command to finish. Keep working on anything that does not depend on the result. If you have \
    nothing else to do, end your response; you will be resumed automatically when the command finishes.";

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    command: String,
    workdir: Option<String>,
    timeout: Option<u64>,
    background: Option<bool>,
    persistent: Option<bool>,
}

pub struct Shell;

#[async_trait]
impl Tool for Shell {
    fn name(&self) -> &'static str {
        "shell"
    }

    fn patience(&self) -> Duration {
        Duration::from_secs(5)
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { command, workdir, timeout, background, persistent } = call.arguments(self.name(), input)?;
        let (turn, engine) = (call.turn, &call.turn.engine);
        let folder = Target::new(turn, workdir.as_deref().unwrap_or("."), turn.here(), Kind::Folder);
        tokio::select! {
            biased;
            () = call.stop.cancelled() => {
                return Err(Failure::new("Command interrupted by the user before it started."));
            }
            approved = approve(call, &command, &folder) => approved?,
        }
        check_folder(&folder)?;
        let session = turn.log.session.to_string();
        let persistent = persistent == Some(true);
        let background = background == Some(true) || persistent;
        let limit = timeout.filter(|timeout| *timeout > 0 && !persistent).map(Duration::from_millis);
        // Of a command that is waited for, only the wait is limited.
        let running =
            launch(call, command.clone(), folder.path, background, limit.filter(|_| background || call.in_script))?;
        let info = running.info();
        call.progress(fields(json!({"shellID": info.id}))).await?;
        let here = &turn.log.location;
        let job = Job::command(&session, &info, persistent);
        if background {
            engine.detach(job, running, here.clone(), Some(here.clone())).await?;
            return Ok(moved(call, &info, None));
        }

        let wait = match call.in_script {
            // A script would not know what to do with half of a result.
            true => Duration::MAX,
            false => limit.unwrap_or(TIMEOUT).min(MAX_TIMEOUT),
        };
        let sent_away = engine.jobs.wait_for(job, running.clone());
        let info = tokio::select! {
            info = running.finished() => info,
            () = call.stop.cancelled() => {
                engine.jobs.take(&info.id);
                running.stop();
                let info = tokio::time::timeout(STOPPING, running.finished()).await;
                return Err(interrupted(call, info.unwrap_or_else(|_| running.info())).await);
            }
            () = sent_away.cancelled() => return Ok(moved(call, &info, None)),
            () = tokio::time::sleep(wait) => {
                if let Some(awaited) = engine.jobs.take(&info.id) {
                    engine.detach(awaited.job, awaited.shell, here.clone(), Some(here.clone())).await?;
                }
                return Ok(moved(call, &info, Some(wait)));
            }
        };
        let Some(awaited) = engine.jobs.take(&info.id) else {
            // The user sent it to the background in the same moment.
            return Ok(moved(call, &info, None));
        };
        let told = awaited.job.updated("completed");
        if call.in_script {
            engine.bus.publish(told.at(here.clone()));
            return ended(&command, &info, running.exceeded()).await;
        }
        let ending = Ending::read(&info, None).await;
        let mut metadata = fields(json!({"status": "completed"}));
        metadata.extend(ending.metadata());
        let content =
            [Some(ending.text().to_owned()), ending.notice].into_iter().flatten().map(Content::text).collect();
        Ok(Output { content, metadata, after: vec![told], ..Output::default() })
    }
}

pub(super) fn check_folder(folder: &Target) -> Result<(), Failure> {
    let wrong = match folder.path.metadata() {
        Ok(info) if info.is_dir() => return Ok(()),
        Ok(_) => "is not a directory",
        Err(_) => "does not exist",
    };
    let text = format!("Working directory {wrong}: {}", folder.path.display());
    Err(Problem::new("unknown", text).into())
}

/// Starts a command for the session. `limit` is the time after which it is stopped.
pub(super) fn launch(
    call: &Call<'_>,
    command: String,
    cwd: PathBuf,
    background: bool,
    limit: Option<Duration>,
) -> Result<Running, Failure> {
    let (turn, engine) = (call.turn, &call.turn.engine);
    let session = &*turn.log.session;
    let mut env: Vec<_> = [("AGENT", "1"), ("THINKITE", "1"), ("THINKITE_SESSION_ID", session)]
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .to_vec();
    if std::env::var_os("AI_AGENT").is_none_or(|agent| agent.is_empty()) {
        env.push(("AI_AGENT".to_owned(), "thinkite".to_owned()));
    }
    let mut metadata = fields(json!({"sessionID": session, "callID": call.id}));
    if background {
        metadata.insert("background".to_owned(), true.into());
    }
    let start = Start {
        command: command.clone(),
        cwd,
        shell: turn.shell(),
        room: turn.room(),
        folder: engine.paths.data.join("shell").join(&turn.project.id),
        location: turn.log.location.clone(),
        metadata,
        base: engine.environment(session),
        env,
        limit,
    };
    engine.shells.start(start).map_err(|_| Failure::new(format!("Unable to execute command: {command}")))
}

/// What the model hears about a command that goes on without it.
fn moved(call: &Call<'_>, info: &Info, limit: Option<Duration>) -> Output {
    let pid = info.pid.map(|pid| format!("PID: {pid}\n")).unwrap_or_default();
    let mut text = format!(
        "Command moved to the background (shell ID: {}).\n{pid}Output is streaming to: {}",
        info.id,
        info.file.display()
    );
    if let Some(limit) = limit {
        text.push_str(&format!(
            "\n\nThe command did not finish within its timeout of {} seconds and was moved to the background. Do not \
             start another copy while it is running.",
            limit.as_secs_f64()
        ));
    }
    if call.in_script {
        let mut value = json!({
            "shellID": info.id, "exitCode": null, "truncated": false, "fullOutputPath": info.file, "pid": info.pid,
            "wallTimeSeconds": seconds(info), "output": text,
        });
        if info.pid.is_none() {
            value.as_object_mut().map(|value| value.shift_remove("pid"));
        }
        return Output { value: Some(value), ..Output::default() };
    }
    let mut metadata = fields(json!({"status": "running", "truncated": false, "shellID": info.id}));
    metadata.extend(info.pid.map(|pid| ("pid".to_owned(), pid.into())));
    Output { content: vec![Content::text(text), Content::text(BACKGROUND)], metadata, ..Output::default() }
}

/// How long the command has run.
fn seconds(info: &Info) -> f64 {
    (info.time.completed.unwrap_or_else(id::now) - info.time.started).max(0) as f64 / 1000.0
}

/// What a script gets when a command is over. `limit` is the time that was too short for it.
async fn ended(command: &str, info: &Info, limit: Option<Duration>) -> Result<Output, Failure> {
    let (mut output, mut truncated) = capture(info).await;
    let place = info.file.to_string_lossy();
    if let Some(limit) = limit {
        let line = command.trim().split('\n').next().unwrap_or_default();
        let line = head(line, 80).map_or_else(|| line.to_owned(), |start| format!("{start}…"));
        let mut message = format!(
            "`{line}` was stopped at its {}-second timeout. If it needs longer, pass a larger timeout.\n\n",
            limit.as_secs_f64()
        );
        message.push_str(&match output.strip_suffix('\n').unwrap_or(&output) {
            _ if output.is_empty() => "It printed nothing.".to_owned(),
            shown => format!("Output so far:\n{shown}"),
        });
        if truncated {
            message.push_str(&format!("\n\nFull output: {place}"));
        }
        return Err(Failure::new(message));
    }
    if truncated {
        // A script can work through more than a model can read.
        (output, truncated) = capture_up_to(&info.file, Room { bytes: SCRIPT_BYTES, lines: usize::MAX }).await;
    }
    let mut value = fields(json!({"exitCode": info.exit}));
    value.extend(info.signal.map(|signal| ("signal".to_owned(), signal.into())));
    value.insert("truncated".to_owned(), truncated.into());
    value.extend(truncated.then(|| ("fullOutputPath".to_owned(), place.into())));
    value.extend(fields(json!({"wallTimeSeconds": seconds(info), "output": output})));
    Ok(Output { value: Some(value.into()), ..Output::default() })
}

/// Asks for the folders outside the project first, then for every command in the script.
pub(super) async fn approve(call: &Call<'_>, command: &str, folder: &Target) -> Result<(), Failure> {
    let turn = call.turn;
    let shell = turn.shell();
    let place = Place { shell: &shell, folder: &folder.path, home: &turn.engine.paths.home };
    let script = match parse(command, &place) {
        Ok(script) => script,
        Err(reason) => return approve_whole(call, command, reason).await,
    };
    let Script { commands, folders } = script;
    let mut targets = vec![folder.clone()];
    targets.extend(folders.iter().map(|place| Target::new(turn, place, &folder.path, Kind::Folder)));
    if let Some(wish) = outside(&targets) {
        call.ask(wish).await?;
    }
    if commands.is_empty() {
        return Ok(());
    }
    let (resources, save) = commands.into_iter().map(|command| (command.text, command.pattern)).unzip();
    call.ask(Wish { action: "shell", resources, save, metadata: None }).await
}

/// Nobody can tell what this script does, so it is approved as a whole or not at all.
async fn approve_whole(call: &Call<'_>, command: &str, reason: Opaque) -> Result<(), Failure> {
    if call.turn.engine.permissions.has_ban(&call.asker, "shell").await? {
        return Err(Failure::new(format!(
            "Portable shell scanner cannot analyze command: {reason}. A shell deny rule is configured and the command \
             cannot be checked against it; rewrite it without eval or other dynamic execution."
        )));
    }
    let anywhere = Wish { action: "external_directory", resources: vec!["*".to_owned()], ..Wish::default() };
    call.ask(anywhere).await?;
    let metadata = Some(json!({"reason": reason.to_string()}));
    call.ask(Wish { action: "shell", resources: vec![command.to_owned()], save: vec![], metadata }).await
}

async fn interrupted(call: &Call<'_>, info: Info) -> Failure {
    let still = if info.status == Status::Running { "; it is still being stopped" } else { "" };
    let state = if call.in_script { "cancelled" } else { "completed" };
    let stopped = format!("Command interrupted by the user (shell ID: {}){still}.", info.id);
    let (shown, truncated) = capture(&info).await;
    let (shown, notice) = match (shown.as_str(), truncated) {
        (_, true) => (shown, stopped),
        ("", false) => (shown, format!("[no output; output file: {}]\n\n{stopped}", info.file.display())),
        (text, false) => (
            text.strip_suffix('\n').unwrap_or(text).to_owned(),
            format!("[full output saved to {}]\n\n{stopped}", info.file.display()),
        ),
    };
    call.turn
        .engine
        .bus
        .publish(Job::command(&call.turn.log.session, &info, false).updated(state).at(call.turn.log.location.clone()));
    let message = if shown.is_empty() { notice.clone() } else { format!("{shown}\n\n{notice}") };
    Failure::new(message)
        .with("interrupted", true)
        .with("truncated", truncated)
        .with("shellID", info.id)
        .with("notice", notice)
}
