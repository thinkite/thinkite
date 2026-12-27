//! A tool server that runs as a program on this machine.

use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use tokio::io::AsyncReadExt;
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::watch;
use tokio_util::sync::{CancellationToken, DropGuard};
use tokio_util::task::TaskTracker;

use super::config::Local;

/// How long it may take to stop by itself.
const POLITE: Duration = Duration::from_secs(2);
/// How long to wait for the reason when it stops talking.
const REASON: Duration = Duration::from_millis(500);
/// How much of what it complained about is kept, in bytes.
const COMPLAINTS: usize = 1000;

/// It stops when this is dropped.
pub struct Process {
    exit: watch::Receiver<Option<ExitStatus>>,
    complaints: Arc<Mutex<Vec<u8>>>,
    _stop: DropGuard,
}

pub fn folder(directory: &Path, home: &Path, cwd: Option<&str>) -> PathBuf {
    match cwd {
        None => directory.to_owned(),
        Some("~") => home.to_owned(),
        Some(cwd) => cwd.strip_prefix("~/").map_or_else(|| directory.join(cwd), |rest| home.join(rest)),
    }
}

impl Process {
    pub fn start(
        server: &Local,
        folder: &Path,
        tasks: &TaskTracker,
    ) -> std::io::Result<(Self, ChildStdout, ChildStdin)> {
        let (program, arguments) = server.command.split_first().ok_or(std::io::ErrorKind::InvalidInput)?;
        let mut child = Command::new(program)
            .args(arguments)
            .current_dir(folder)
            .envs(&server.environment)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()?;
        let missing = || std::io::Error::other("the program has no input or output");
        let input = child.stdin.take().ok_or_else(missing)?;
        let output = child.stdout.take().ok_or_else(missing)?;
        let mut errors = child.stderr.take().ok_or_else(missing)?;
        let group = child.id().and_then(|pid| i32::try_from(pid).ok()).map(Pid::from_raw);

        let complaints = Arc::new(Mutex::new(vec![]));
        let kept = complaints.clone();
        tokio::spawn(async move {
            let mut piece = [0; 4096];
            while let Ok(count @ 1..) = errors.read(&mut piece).await {
                let mut kept = kept.lock().unwrap();
                kept.extend_from_slice(&piece[..count]);
                let extra = kept.len().saturating_sub(COMPLAINTS);
                kept.drain(..extra);
            }
        });

        let (tell, exit) = watch::channel(None);
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        tasks.spawn(async move {
            let signal = |signal| {
                // Fails when the whole group is gone already.
                let _ = group.map(|group| killpg(group, signal));
            };
            let status = tokio::select! {
                status = child.wait() => status,
                () = stopped.cancelled() => {
                    signal(Signal::SIGTERM);
                    let status = tokio::time::timeout(POLITE, child.wait()).await;
                    match status {
                        Ok(status) => status,
                        Err(_) => {
                            signal(Signal::SIGKILL);
                            child.wait().await
                        }
                    }
                }
            };
            // Whatever it left behind goes too.
            signal(Signal::SIGKILL);
            let _ = tell.send(status.ok());
        });
        Ok((Self { exit, complaints, _stop: stop.drop_guard() }, output, input))
    }

    /// Why it does not talk any more, if it is because it ended.
    pub async fn reason(&self) -> Option<String> {
        let mut exit = self.exit.clone();
        let status =
            tokio::time::timeout(REASON, exit.wait_for(Option::is_some)).await.ok()?.ok()?.as_ref().copied()?;
        let how = match status.code() {
            Some(code) => format!("with code {code}"),
            None => "because it was killed".to_owned(),
        };
        let complaints = String::from_utf8_lossy(&self.complaints.lock().unwrap()).trim().to_owned();
        let complaints = if complaints.is_empty() { complaints } else { format!(": {complaints}") };
        Some(format!("MCP server process exited {how}{complaints}"))
    }

    pub async fn ended(&self) {
        let mut exit = self.exit.clone();
        let _ = exit.wait_for(Option::is_some).await;
    }
}
