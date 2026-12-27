//! Runs commands. Their output goes to a file, so that it outlives the command and never fills the memory.

pub mod ending;
pub mod parse;
pub mod scan;

use futures_util::future::join_all;
use std::collections::VecDeque;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use serde::Serialize;
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::id;
use crate::project::Location;
use crate::tool::output::Room;

/// How long a command may take to stop before it is killed.
const POLITE: Duration = Duration::from_secs(3);
/// How many finished commands can still be looked at.
const REMEMBERED: usize = 25;

/// Tells programs that nobody sits at the terminal.
const ENVIRONMENT: &[(&str, &str)] = &[
    ("TERM", "dumb"),
    ("NO_COLOR", "1"),
    ("COLORTERM", ""),
    ("PAGER", "cat"),
    ("GIT_PAGER", "cat"),
    ("GH_PAGER", "cat"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_EDITOR", "false"),
    ("GIT_SEQUENCE_EDITOR", "false"),
    ("DEBIAN_FRONTEND", "noninteractive"),
    ("CARGO_TERM_PROGRESS_WHEN", "never"),
    ("PIP_NO_INPUT", "1"),
    ("PIP_PROGRESS_BAR", "off"),
    ("THINKITE_TERMINAL", "1"),
];

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Exited,
    Killed,
    /// It took longer than it was allowed to.
    Timeout,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Info {
    pub id: String,
    pub status: Status,
    pub command: String,
    pub cwd: PathBuf,
    pub shell: PathBuf,
    pub file: PathBuf,
    pub metadata: Map<String, Value>,
    pub time: Times,
    pub pid: Option<u32>,
    pub exit: Option<i32>,
    pub signal: Option<&'static str>,
    #[serde(skip)]
    pub room: Room,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Times {
    pub started: i64,
    pub completed: Option<i64>,
}

/// What to run, where, and for whom.
pub struct Start {
    pub command: String,
    pub cwd: PathBuf,
    pub shell: PathBuf,
    /// How much of the output the model gets.
    pub room: Room,
    pub folder: PathBuf,
    pub location: Location,
    pub metadata: Map<String, Value>,
    /// The variables the command starts with, if not those of the server.
    pub base: Option<Vec<(String, String)>>,
    pub env: Vec<(String, String)>,
    /// The time after which it is stopped.
    pub limit: Option<Duration>,
}

/// A command, running or finished.
#[derive(Clone)]
pub struct Running {
    info: watch::Receiver<Info>,
    stop: CancellationToken,
    limit: Option<Duration>,
}

impl Running {
    pub fn info(&self) -> Info {
        self.info.borrow().clone()
    }

    pub fn stop(&self) {
        self.stop.cancel();
    }

    /// The time that was too short, if that is why it ended.
    pub fn exceeded(&self) -> Option<Duration> {
        self.limit.filter(|_| self.info.borrow().status == Status::Timeout)
    }

    /// Waits for the end of the command.
    pub async fn finished(&self) -> Info {
        let mut info = self.info.clone();
        let done = info.wait_for(|info| info.status != Status::Running).await.map(|info| info.clone());
        done.unwrap_or_else(|_| self.info())
    }
}

pub struct Shells {
    bus: Bus,
    commands: Mutex<VecDeque<(Location, Running)>>,
}

impl Shells {
    pub fn new(bus: Bus) -> Arc<Self> {
        Arc::new(Self { bus, commands: Mutex::default() })
    }

    pub fn start(self: &Arc<Self>, start: Start) -> std::io::Result<Running> {
        let id = id::ascending("sh");
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&start.folder)?;
        let file = start.folder.join(format!("{id}.out"));
        let output = std::fs::OpenOptions::new().create_new(true).append(true).mode(0o600).open(&file)?;
        let mut command = tokio::process::Command::new(&start.shell);
        if name(&start.shell) == "zsh" {
            command.args(["+o", "nomatch"]);
        }
        if let Some(base) = start.base {
            command.env_clear().envs(base);
        }
        let mut child = command
            .arg("-c")
            .arg(&start.command)
            .current_dir(&start.cwd)
            .envs(ENVIRONMENT.iter().copied())
            .envs(start.env)
            .stdin(Stdio::null())
            .stdout(output.try_clone()?)
            .stderr(output)
            .process_group(0)
            .spawn()?;
        let info = Info {
            id,
            status: Status::Running,
            command: start.command,
            cwd: start.cwd,
            shell: start.shell,
            room: start.room,
            file,
            metadata: start.metadata,
            time: Times { started: id::now(), completed: None },
            pid: child.id(),
            exit: None,
            signal: None,
        };
        let created = Event::new("shell.created", json!({"info": info})).at(start.location.clone());
        self.bus.publish(created);
        let group = info.pid.and_then(|pid| i32::try_from(pid).ok()).map(Pid::from_raw);
        let (tell, listen) = watch::channel(info);
        let running = Running { info: listen, stop: CancellationToken::new(), limit: start.limit };
        self.remember(start.location.clone(), running.clone());

        let (stop, shells) = (running.stop.clone(), self.clone());
        tokio::spawn(async move {
            let stopped = async {
                let Some(limit) = start.limit else {
                    stop.cancelled().await;
                    return Status::Killed;
                };
                tokio::select! {
                    () = stop.cancelled() => Status::Killed,
                    () = tokio::time::sleep(limit) => Status::Timeout,
                }
            };
            let (status, ending) = tokio::select! {
                status = child.wait() => (status, Status::Exited),
                ending = stopped => {
                    signal(group, Signal::SIGTERM);
                    let status = tokio::time::timeout(POLITE, child.wait()).await;
                    // Whatever the command left behind in its group goes too.
                    signal(group, Signal::SIGKILL);
                    match status {
                        Ok(status) => (status, ending),
                        Err(_) => (child.wait().await, ending),
                    }
                }
            };
            let status = status.ok();
            tell.send_modify(|info| {
                info.status = ending;
                info.time.completed = Some(id::now());
                info.exit = status.and_then(|status| status.code());
                info.signal = status
                    .and_then(|status| status.signal())
                    .and_then(|signal| Signal::try_from(signal).ok())
                    .map(Signal::as_str);
            });
            let info = tell.borrow().clone();
            let mut data = json!({"id": info.id, "status": info.status});
            if let Some(exit) = info.exit {
                data["exit"] = exit.into();
            }
            shells.bus.publish(Event::new("shell.exited", data).at(start.location));
            shells.forget_old();
        });
        Ok(running)
    }

    fn remember(&self, location: Location, running: Running) {
        self.commands.lock().unwrap().push_back((location, running));
    }

    fn forget_old(&self) {
        let mut commands = self.commands.lock().unwrap();
        let done = |(_, running): &(Location, Running)| running.info.borrow().status != Status::Running;
        let mut extra = commands.iter().filter(|command| done(command)).count().saturating_sub(REMEMBERED);
        commands.retain(|command| {
            if extra == 0 || !done(command) {
                return true;
            }
            extra -= 1;
            let (location, running) = command;
            let id = running.info.borrow().id.clone();
            self.bus.publish(Event::new("shell.deleted", json!({"id": id})).at(location.clone()));
            false
        });
    }

    pub fn find(&self, location: &Location, id: &str) -> Result<Running> {
        let commands = self.commands.lock().unwrap();
        let found = commands.iter().find(|(place, running)| place == location && running.info.borrow().id == id);
        found.map(|(_, running)| running.clone()).ok_or_else(|| Error::ShellNotFound(id.to_owned()))
    }

    /// Forgets a command and stops it.
    pub fn remove(&self, location: &Location, id: &str) {
        let Ok(running) = self.find(location, id) else { return };
        self.commands.lock().unwrap().retain(|(_, other)| other.info.borrow().id != id);
        self.bus.publish(Event::new("shell.deleted", json!({"id": id})).at(location.clone()));
        running.stop();
    }

    pub fn running(&self, location: &Location) -> Vec<Info> {
        let commands = self.commands.lock().unwrap();
        let here = commands.iter().filter(|(place, _)| place == location).map(|(_, running)| running.info());
        here.filter(|info| info.status == Status::Running).collect()
    }

    /// Stops everything, because the server stops. Returns when it is over.
    pub async fn close(&self) {
        let commands: Vec<_> = self.commands.lock().unwrap().iter().map(|(_, running)| running.clone()).collect();
        commands.iter().for_each(Running::stop);
        let over = join_all(commands.iter().map(Running::finished));
        if tokio::time::timeout(POLITE + Duration::from_secs(1), over).await.is_err() {
            tracing::warn!("some commands did not end in time");
        }
    }
}

fn signal(group: Option<Pid>, signal: Signal) {
    if let Some(group) = group {
        // Fails when the whole group is gone already.
        let _ = killpg(group, signal);
    }
}

pub fn name(shell: &Path) -> &str {
    shell.file_name().and_then(|name| name.to_str()).unwrap_or("sh")
}

/// The shell for commands: the one from the settings, or the user's own if it understands usual shell scripts.
pub fn choose(wanted: Option<&str>) -> PathBuf {
    if let Some(wanted) = wanted {
        return wanted.into();
    }
    let own = std::env::var_os("SHELL").map(PathBuf::from);
    let usual = if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" };
    let fits = |shell: &PathBuf| understands_scripts(shell) && shell.exists();
    own.filter(fits).or_else(|| Some(usual.into()).filter(fits)).unwrap_or_else(|| "/bin/sh".into())
}

fn understands_scripts(shell: &Path) -> bool {
    !matches!(name(shell), "fish" | "nu")
}

/// A shell on this machine.
#[derive(Debug, Serialize)]
pub struct Installed {
    path: String,
    name: String,
    /// Whether it can run the commands of the model.
    acceptable: bool,
}

pub fn installed() -> Vec<Installed> {
    let list = std::fs::read_to_string("/etc/shells").unwrap_or_default();
    let mut paths: Vec<_> = list.lines().filter(|line| !line.trim().is_empty() && !line.starts_with('#')).collect();
    if paths.is_empty() {
        paths = vec!["/bin/bash", "/bin/zsh", "/bin/sh"];
    }
    let mut seen = std::collections::HashSet::new();
    paths.retain(|path| seen.insert(*path));
    let one = |path: &str| {
        let name = name(Path::new(path)).to_lowercase();
        Installed { path: path.to_owned(), acceptable: understands_scripts(Path::new(path)), name }
    };
    paths.into_iter().map(one).collect()
}

/// A piece of the output.
#[derive(Debug, Serialize)]
pub struct Piece {
    pub output: String,
    /// Where the next piece starts.
    pub cursor: u64,
    pub size: u64,
    pub truncated: bool,
}

/// Reads up to `limit` bytes from byte `cursor` on, without tearing a character apart.
pub async fn piece(file: &Path, cursor: u64, limit: u64) -> Result<Piece> {
    let mut file = tokio::fs::File::open(file).await?;
    let size = file.metadata().await?.len();
    let start = cursor.min(size);
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut bytes = vec![];
    file.take(limit).read_to_end(&mut bytes).await?;
    if let Err(error) = std::str::from_utf8(&bytes)
        && error.error_len().is_none()
        && error.valid_up_to() > 0
    {
        bytes.truncate(error.valid_up_to());
    }
    let cursor = start + bytes.len() as u64;
    Ok(Piece { output: String::from_utf8_lossy(&bytes).into_owned(), cursor, size, truncated: false })
}
