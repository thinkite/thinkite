//! The program that holds the terminals. It is a separate process with a socket, and it comes with this server.
//!
//! It ends by itself when the connection that claimed it is closed, so nothing is left when this server dies.

use std::io::{ErrorKind, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use flate2::read::GzDecoder;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::UnixStream;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::{Instant, sleep, timeout};
use tokio_util::codec::{Framed, LengthDelimitedCodec};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::paths::{Paths, setting};

const VERSION: &str = "0.6.1";
const PROTOCOL: u32 = 9;
/// The longest message, in bytes.
const MAX_FRAME: usize = 8 * 1024 * 1024;
/// How long the program may take to start or to answer.
const PATIENCE: Duration = Duration::from_secs(5);

macro_rules! program {
    ($name:literal) => {
        Some(include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/pty/", $name, ".gz")))
    };
}

/// Built by the makers of opencode, for this system.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const PROGRAM: Option<&[u8]> = program!("darwin-arm64");
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
const PROGRAM: Option<&[u8]> = program!("darwin-x64");
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const PROGRAM: Option<&[u8]> = program!("linux-arm64");
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const PROGRAM: Option<&[u8]> = program!("linux-x64");
#[cfg(not(any(
    all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64")),
    all(target_os = "linux", any(target_arch = "aarch64", target_arch = "x86_64")),
)))]
const PROGRAM: Option<&[u8]> = None;

#[derive(Debug, thiserror::Error)]
pub enum Trouble {
    /// The program understood but refused, which mostly means that there is no such terminal.
    #[error("{0}")]
    Refused(String),
    #[error("{0}")]
    Down(String),
}

impl Trouble {
    fn down(error: impl std::fmt::Display) -> Self {
        Self::Down(error.to_string())
    }
}

#[derive(Debug, Deserialize)]
pub struct Process {
    pub id: u64,
    pub pid: Option<u32>,
    pub command: Vec<String>,
    pub cwd: String,
    /// The session it belongs to.
    pub group_id: String,
    pub lifecycle: Lifecycle,
    pub output_head: u64,
    pub output_tail: u64,
    pub pty: Option<Screen>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum Lifecycle {
    Running,
    Exited { exit_code: Option<i64> },
    Failed,
}

#[derive(Debug, Deserialize)]
pub struct Screen {
    pub title: String,
    pub user_title: Option<String>,
    pub foreground_process: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Its size counts, and only one can have it.
    Controller,
    Observer,
}

/// What the program answers, or tells whoever watches a terminal.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Answer {
    Created {
        process: Process,
    },
    Processes {
        processes: Vec<Process>,
    },
    Process {
        process: Process,
    },
    Ok,
    Owned,
    Snapshot {
        process: Process,
        text: String,
        checkpoint_base64: String,
        cursor_x: u32,
        cursor_y: u32,
    },
    Attached {
        process: Process,
        role: Role,
        generation: u64,
        requested_offset: u64,
        available_offset: u64,
        end_offset: u64,
        truncated: bool,
        replay_base64: String,
    },
    Resized {
        cols: u16,
        rows: u16,
        generation: u64,
        checkpoint_base64: String,
    },
    Exited {
        exit_code: Option<i64>,
        final_offset: u64,
    },
    ControllerChanged {
        attachment_id: Option<String>,
        generation: u64,
    },
    TitleChanged {
        title: String,
    },
    ForegroundProcessChanged {
        process: Option<String>,
    },
    Error {
        message: String,
    },
    #[serde(other)]
    Other,
}

/// Where the running program can be reached, written down by itself.
#[derive(Debug, Deserialize)]
struct Registration {
    instance_id: String,
    protocol: u32,
    socket: PathBuf,
    token: String,
}

struct Running {
    registration: Registration,
    gone: CancellationToken,
    _claim: DropGuard,
}

pub type Frames = Framed<UnixStream, LengthDelimitedCodec>;

pub struct Daemon {
    /// Each running program has a folder of its own in here.
    root: PathBuf,
    programs: PathBuf,
    running: Mutex<Option<Arc<Running>>>,
}

impl Registration {
    async fn open(&self) -> Result<Frames, Trouble> {
        let stream = UnixStream::connect(&self.socket).await.map_err(Trouble::down)?;
        Ok(LengthDelimitedCodec::builder().max_frame_length(MAX_FRAME).new_framed(stream))
    }

    /// Asks for something on a connection of its own, which stays open for what comes after the answer.
    async fn ask(&self, request: Value) -> Result<(Answer, Frames), Trouble> {
        let ask = async {
            let mut frames = self.open().await?;
            let request = json!({"token": self.token, "request": request}).to_string();
            frames.send(Bytes::from(request)).await.map_err(Trouble::down)?;
            let answer = frames.next().await.ok_or_else(|| Trouble::down("opencode-pty closed without an answer"))?;
            match read(&answer.map_err(Trouble::down)?)? {
                Answer::Error { message } => Err(Trouble::Refused(message)),
                answer => Ok((answer, frames)),
            }
        };
        timeout(PATIENCE, ask).await.map_err(|_| Trouble::down("opencode-pty request timed out"))?
    }
}

pub fn read(frame: &BytesMut) -> Result<Answer, Trouble> {
    serde_json::from_slice(frame).map_err(Trouble::down)
}

impl Daemon {
    pub fn new(paths: &Paths) -> Self {
        Self { root: paths.data.join("pty"), programs: paths.data.join("bin"), running: Mutex::default() }
    }

    /// Nothing if it does not run and need not be started.
    pub async fn ask(&self, request: Value, start: bool) -> Result<Option<(Answer, Frames)>, Trouble> {
        let running = {
            let mut running = self.running.lock().await;
            if running.as_ref().is_some_and(|running| running.gone.is_cancelled()) {
                *running = None;
            }
            match &*running {
                Some(running) => running.clone(),
                None if start => running.insert(Arc::new(self.start().await?)).clone(),
                None => return Ok(None),
            }
        };
        running.registration.ask(request).await.map(Some)
    }

    async fn start(&self) -> Result<Running, Trouble> {
        let program = self.program().map_err(|error| Trouble::Down(format!("{error:#}")))?;
        let name = uuid::Uuid::new_v4().to_string();
        let folder = self.root.join(&name);
        let mut child = Command::new(program)
            .args(["daemon", "--runtime-dir"])
            .arg(&self.root)
            .args(["--name", &name])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(Trouble::down)?;
        let ready = async {
            let deadline = Instant::now() + PATIENCE;
            loop {
                let failed = match self.claim(&folder).await {
                    Ok(running) => return Ok(running),
                    Err(error) => error,
                };
                let ended = child.try_wait().ok().flatten().is_some();
                if ended || Instant::now() > deadline {
                    return Err(failed);
                }
                sleep(Duration::from_millis(20)).await;
            }
        };
        let running = ready.await;
        if running.is_err() {
            // It is of no use, and may be gone already.
            let _ = child.start_kill();
        }
        tokio::spawn(async move {
            let _ = child.wait().await;
            let _ = tokio::fs::remove_dir_all(folder).await;
        });
        running
    }

    /// Makes a program that has started ours. It ends together with the connection.
    async fn claim(&self, folder: &Path) -> Result<Running, Trouble> {
        let file = tokio::fs::read(folder.join("service.json")).await.map_err(Trouble::down)?;
        let registration: Registration = serde_json::from_slice(&file).map_err(Trouble::down)?;
        if registration.protocol != PROTOCOL {
            let spoken = registration.protocol;
            return Err(Trouble::Down(format!("opencode-pty speaks protocol {spoken} instead of {PROTOCOL}")));
        }
        let own = json!({"op": "own", "instance_id": registration.instance_id});
        let (Answer::Owned, mut connection) = registration.ask(own).await? else {
            return Err(Trouble::down("opencode-pty cannot be claimed"));
        };
        let (gone, claim) = (CancellationToken::new(), CancellationToken::new());
        let (tell, dropped) = (gone.clone(), claim.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = connection.next() => tell.cancel(),
                () = dropped.cancelled() => {}
            }
        });
        Ok(Running { registration, gone, _claim: claim.drop_guard() })
    }

    /// Ends it, and with it all terminals.
    pub async fn close(&self) {
        self.running.lock().await.take();
    }

    /// Unpacks the program the first time.
    fn program(&self) -> anyhow::Result<PathBuf> {
        if let Some(path) = setting("PTY_BIN") {
            return Ok(path.into());
        }
        let packed = PROGRAM.ok_or_else(|| anyhow::anyhow!("There are no terminals on this system"))?;
        let path = self.programs.join(format!("opencode-pty-{VERSION}"));
        let mut program = vec![];
        GzDecoder::new(packed).read_to_end(&mut program)?;
        let is_there = match std::fs::metadata(&path) {
            Ok(file) => file.len() == program.len() as u64,
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => return Err(error.into()),
        };
        if !is_there {
            std::fs::create_dir_all(&self.programs)?;
            // Another server may be doing the same.
            let draft = self.programs.join(uuid::Uuid::new_v4().to_string());
            std::fs::write(&draft, program)?;
            std::fs::set_permissions(&draft, std::fs::Permissions::from_mode(0o755))?;
            std::fs::rename(&draft, &path)?;
        }
        Ok(path)
    }
}
