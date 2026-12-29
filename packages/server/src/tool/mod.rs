//! The tools of the agent. Each one checks its input, asks for approval and then acts.

mod check;
mod diff;
mod execute;
pub mod files;
pub mod mcp;
mod models;
pub mod output;
mod patch;
mod question;
mod read;
mod repair;
mod search;
mod server;
pub mod sessions;
mod shell;
mod skill;
mod subagent;
mod web;
mod write;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::event::Event;
use crate::input;
use crate::lock::Locks;
use crate::paths::Paths;
use crate::permission::{Asker, Refusal, Source, Wish, never};
use crate::run::Turn;
use crate::script::signature::short;
use crate::session::message::{Content, Native, Problem};
use crate::session::{Change, Rule};

const INTERRUPTED: &str = "Tool execution interrupted";
const HOUR: Duration = Duration::from_secs(60 * 60);

/// Something the agent can do.
#[async_trait]
pub trait Tool: Send + Sync {
    fn name(&self) -> &'static str;

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure>;

    /// How long the tool may take to tidy up when it is stopped. Without that it is dropped where it is.
    fn patience(&self) -> Duration {
        Duration::ZERO
    }
}

/// What the model is told about a tool.
#[derive(Debug, Clone, Deserialize)]
pub struct Definition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    /// The model may write the only argument as plain text in this form, if it knows how.
    #[serde(default)]
    pub freeform: Option<opencode_ai::Freeform>,
}

#[derive(Debug, Default)]
pub struct Output {
    pub content: Vec<Content>,
    pub metadata: Native,
    /// What a script gets instead of the text.
    pub value: Option<Value>,
    /// The model needs all of it, however long it is.
    pub whole: bool,
    /// Told right after the result.
    pub after: Vec<Event>,
}

impl Output {
    fn text(text: impl Into<String>) -> Self {
        Self { content: vec![Content::text(text)], ..Self::default() }
    }

    fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.metadata.insert(key.to_owned(), value.into());
        self
    }

    /// Adds what a script gets, if one asked.
    fn giving(self, call: &Call<'_>, value: impl FnOnce() -> Value) -> Self {
        Self { value: call.in_script.then(value), ..self }
    }
}

#[derive(Debug)]
pub struct Failure {
    pub problem: Problem,
    pub content: Vec<Content>,
    pub metadata: Native,
    /// The user does not want the agent to go on.
    pub declined: bool,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Problem::new("tool.execution", message).into()
    }

    fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.metadata.insert(key.to_owned(), value.into());
        self
    }
}

impl From<Problem> for Failure {
    fn from(problem: Problem) -> Self {
        Self { problem, content: vec![], metadata: Native::new(), declined: false }
    }
}

impl From<crate::error::Error> for Failure {
    fn from(error: crate::error::Error) -> Self {
        Problem::from(error).into()
    }
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Forbidden(action) => {
                Problem::new("permission.rejected", format!("Permission denied: {action}")).into()
            }
            Refusal::Rejected(why) => Problem::new("permission.rejected", why).into(),
            Refusal::Declined => Self { declined: true, ..Problem::aborted("The user declined this tool call").into() },
            Refusal::Cancelled => Problem::aborted(INTERRUPTED).into(),
        }
    }
}

/// A tool call of the model, or of a script that the model wrote.
pub struct Call<'a> {
    pub turn: &'a Turn,
    /// The tools that the model was told about.
    offered: &'a [Definition],
    in_script: bool,
    message: String,
    id: String,
    stop: CancellationToken,
    asker: Asker,
    progress: Mutex<Native>,
}

impl<'a> Call<'a> {
    pub fn new(
        turn: &'a Turn,
        offered: &'a [Definition],
        message: String,
        id: String,
        stop: CancellationToken,
    ) -> Self {
        let asker = Asker {
            session: turn.log.session.to_string(),
            project: turn.project.id.clone(),
            location: turn.log.location.clone(),
            agent: turn.agent.permissions.iter().cloned().collect(),
            source: Source { kind: "tool", message: message.clone(), call: id.clone() },
        };
        Self { turn, offered, in_script: false, message, id, stop, asker, progress: Mutex::default() }
    }

    /// Reads the arguments of the tool `name`, or tells the model what is wrong with them.
    fn arguments<T: DeserializeOwned>(&self, name: &str, value: Value) -> Result<T, Failure> {
        let given = value.clone();
        input::read(value).map_err(|mismatch| {
            let schema = self.offered.iter().find(|tool| tool.name == name).map(|tool| &tool.parameters);
            self.misfit(name, &mismatch.as_line(), schema.unwrap_or(&Value::Null), &given)
        })
    }

    fn misfit(&self, name: &str, issues: &str, schema: &Value, given: &Value) -> Failure {
        // The model knows the schema already, unless a script made the call.
        let expected = match self.in_script {
            true => format!("\n\nExpected input: {}", short(schema)),
            false => String::new(),
        };
        let given = serde_json::to_string_pretty(given).unwrap_or_default();
        Failure::new(format!(
            "Invalid arguments for tool \"{name}\":\n{issues}{expected}\n\nArguments provided:\n{given}\n\nUpdate the \
             arguments and call the tool again."
        ))
    }

    /// A call that a script makes. To the user it looks like a part of the call that runs the script.
    fn nested(&self, stop: CancellationToken) -> Self {
        let (message, id) = (self.message.clone(), self.id.clone());
        Self { in_script: true, ..Self::new(self.turn, self.offered, message, id, stop) }
    }

    /// Returns once the user or the rules allow it.
    async fn ask(&self, wish: Wish<'_>) -> Result<(), Failure> {
        match self.turn.engine.permissions.ask(&self.asker, wish).await? {
            Err(refusal) => Err(self.refused(refusal)),
            Ok(()) => Ok(()),
        }
    }

    fn refused(&self, refusal: Refusal) -> Failure {
        match refusal {
            // This is how scripts know it from opencode.
            Refusal::Declined if self.in_script => Failure::new("Permission.DeclinedError"),
            refusal => refusal.into(),
        }
    }

    /// Whether it would be allowed without asking.
    async fn may(&self, action: &str, resource: &str) -> bool {
        let wish = Wish { action, resources: vec![resource.to_owned()], ..Wish::default() };
        let effect = self.turn.engine.permissions.judge(&self.asker, &wish).await;
        effect.is_ok_and(|effect| effect == crate::session::Effect::Allow)
    }

    /// Lets the user see how far the tool is. If it fails, this stays with the failure.
    async fn progress(&self, metadata: Native) -> Result<(), Failure> {
        if self.in_script {
            // The user follows the script as a whole.
            return Ok(());
        }
        self.progress.lock().unwrap().extend(metadata.clone());
        let change = Change::ToolProgress { message: self.message.clone(), id: self.id.clone(), metadata };
        Ok(self.turn.log.tell(change).await?)
    }
}

/// Only the fields that there is something to say about.
fn given(value: Value) -> Value {
    let Value::Object(fields) = value else { return value };
    fields.into_iter().filter(|(_, value)| !value.is_null()).collect()
}

enum Target<'a> {
    Own(&'a dyn Tool),
    Scripted(mcp::Scripted),
}

/// A tool that the model called, maybe not by its right name.
pub struct Found<'a> {
    target: Target<'a>,
    schema: Value,
    /// How to call it next time.
    note: Option<String>,
}

pub struct Tools {
    tools: Vec<Box<dyn Tool>>,
    definitions: Vec<Definition>,
    limits: output::Limits,
}

impl Tools {
    pub fn new(paths: &Paths) -> Self {
        let locks = Arc::new(Locks::default());
        let tools: Vec<Box<dyn Tool>> = vec![
            Box::new(write::Edit { locks: locks.clone() }),
            Box::new(write::Write { locks: locks.clone() }),
            Box::new(patch::Patch { locks }),
            Box::new(search::Glob),
            Box::new(search::Grep),
            Box::new(question::Question),
            Box::new(read::Read),
            Box::new(server::Server),
            Box::new(shell::Shell),
            Box::new(skill::Skill),
            Box::new(subagent::Subagent),
            Box::new(web::WebFetch),
            Box::new(web::WebSearch),
            Box::new(execute::Execute),
        ];
        let definitions = serde_json::from_str(include_str!("definitions.json")).expect("the file is part of the code");
        let folder = paths.data.join("tool-output");
        sweep([folder.clone(), paths.data.join("shell")]);
        Self { tools, definitions, limits: output::Limits { folder } }
    }

    /// The tools the agent may use under these rules.
    pub fn definitions(&self, rules: &[Rule], shell: &Path) -> Vec<Definition> {
        let system = if cfg!(target_os = "macos") { "macOS" } else { "Linux" };
        let year = chrono::Local::now().format("%Y").to_string();
        let fill = |text: &str| {
            text.replace("${OS}", system).replace("${SHELL}", crate::shell::name(shell)).replace("${YEAR}", &year)
        };
        let allowed = self.definitions.iter().filter(|tool| {
            // It runs commands as well.
            let runs_banned = tool.name == "server" && never(rules, "shell");
            !runs_banned && !never(rules, action(&tool.name))
        });
        allowed.map(|tool| Definition { description: fill(&tool.description), ..tool.clone() }).collect()
    }

    /// A tool of this server and its schema, if the model was told about it.
    fn own(&self, offered: &[Definition], name: &str) -> Option<(Target<'_>, Value)> {
        let schema = offered.iter().find(|tool| tool.name == name)?.parameters.clone();
        Some((Target::Own(&**self.tools.iter().find(|tool| tool.name() == name)?), schema))
    }

    /// What the model means by a name. `offered` are the tools it was told about.
    pub fn find(&self, turn: &Turn, offered: &[Definition], name: &str) -> Option<Found<'_>> {
        let own = |name: &str| {
            let (target, schema) = self.own(offered, name)?;
            Some(Found { target, schema, note: None })
        };
        if let Some(found) = own(name) {
            return Some(found);
        }
        if let Some(tool) = mcp::Scripted::find(turn, name) {
            let is_direct = offered.iter().any(|tool| tool.name == name);
            let note = (!is_direct).then(|| {
                let expression = tool.expression();
                format!(
                    "{name} is a Code Mode tool, so this ran inside execute as {expression}(input). Call it there next \
                     time."
                )
            });
            return Some(Found { schema: tool.schema(), target: Target::Scripted(tool), note });
        }
        // Models know this one from other agents.
        let shell = own("shell").filter(|_| matches!(name, "bash" | "Bash"))?;
        let note = format!("There is no \"{name}\" tool, so this ran as \"shell\". Call \"shell\" next time.");
        Some(Found { note: Some(note), ..shell })
    }

    pub async fn run(&self, found: Found<'_>, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let result = self.perform(&found.target, &found.schema, call, input).await;
        let note = found.note.map(|note| format!("<tool-repair>\n{note}\n</tool-repair>"));
        match result {
            Ok(mut output) => {
                // First, so that it is not cut when the result is long.
                output.content.splice(0..0, note.map(Content::text));
                Ok(self.limits.apply(output, call.turn.room()).await)
            }
            Err(mut failure) => {
                if let Some(note) = note {
                    failure.problem.message = format!("{note}\n\n{}", failure.problem.message);
                }
                let mut metadata = std::mem::take(&mut *call.progress.lock().unwrap());
                metadata.extend(failure.metadata);
                failure.metadata = metadata;
                let message = Output::text(std::mem::take(&mut failure.problem.message));
                if let [Content::Text { text }] = &mut self.limits.apply(message, call.turn.room()).await.content[..] {
                    failure.problem.message = std::mem::take(text);
                }
                Err(failure)
            }
        }
    }

    /// Runs a tool, whoever called it.
    async fn perform(
        &self,
        target: &Target<'_>,
        schema: &Value,
        call: &Call<'_>,
        mut input: Value,
    ) -> Result<Output, Failure> {
        let (patience, name) = match target {
            Target::Own(tool) => (tool.patience(), tool.name().to_owned()),
            Target::Scripted(tool) => (Duration::ZERO, tool.name()),
        };
        if name == "shell"
            && let Some(fields) = input.as_object_mut()
            && !fields.contains_key("workdir")
            && let Some(folder) = fields.shift_remove("cwd")
        {
            fields.insert("workdir".to_owned(), folder);
        }
        let input = repair::repair(input, schema);
        if let Some(issues) = check::check(&input, schema, matches!(target, Target::Scripted(_))) {
            return Err(call.misfit(&name, &issues, schema, &input));
        }
        let stopped = async {
            call.stop.cancelled().await;
            tokio::time::sleep(patience).await;
        };
        let run = async {
            match target {
                Target::Own(tool) => tool.run(call, input).await,
                Target::Scripted(tool) => tool.run(call, input, &self.limits).await,
            }
        };
        tokio::select! {
            biased;
            result = run => result,
            () = stopped => Err(Problem::aborted(INTERRUPTED).into()),
        }
    }
}

fn fields(value: Value) -> Native {
    match value {
        Value::Object(fields) => fields,
        _ => Native::new(),
    }
}

/// The action that rules use for a tool.
fn action(tool: &str) -> &str {
    if matches!(tool, "write" | "patch") { "edit" } else { tool }
}

/// Clears away old output, now and then every hour.
fn sweep(folders: [PathBuf; 2]) {
    std::thread::spawn(move || {
        loop {
            let [outputs, shells] = &folders;
            output::sweep(outputs);
            // The output of commands is kept apart for each project.
            let projects = std::fs::read_dir(shells).into_iter().flatten().flatten();
            projects.for_each(|project| output::sweep(&project.path()));
            std::thread::sleep(HOUR);
        }
    });
}
