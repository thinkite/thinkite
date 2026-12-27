//! Opens the terminal interface of the installed opencode. The server behind it runs in the background, is started when
//! it is not there yet, and stays when the interface is closed.

use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use tokio::time::{Instant, sleep};

use crate::paths::{Identity, OPENCODE, Paths};
use crate::service;

/// How long the server may take to answer. It may have to wait for the one of opencode to end.
const START: Duration = Duration::from_secs(30);

/// The answer to a call without the flag.
pub const EXPLANATION: &str = "nothing was started.\n\n\
    oc-slim takes the place of the server of opencode, and reads and writes your real opencode sessions.\n\
    This is an experiment, and there are risks. If you want it, say so:\n\n  \
    oc-slim --as-opencode         opens the interface of opencode\n  \
    oc-slim serve --as-opencode   runs only the server\n\n\
    `oc-slim run` gives the agent one task, without opencode and away from your sessions there.";

/// Said whenever the server starts.
pub fn warn(paths: &Paths) {
    eprintln!(
        "Experimental: oc-slim now stands in for opencode, and reads and writes your real opencode sessions.\n\
         Until it stops, `opencode` in any folder uses it, and so does the desktop app. Better leave the settings there alone.\n\
         Server plugins of opencode do not run. `oc-slim stop` puts opencode back.\n\
         No backup is made. To make one yourself:\n  \
         sqlite3 '{}' \"VACUUM INTO 'opencode-backup.db'\"\n",
        paths.database.display()
    );
}

/// Replaces this program with opencode's, which gets `rest`.
pub async fn interface(force: bool, rest: &[String], client: &reqwest::Client) -> Result<()> {
    let installed = version()?;
    // Any other would put its own server back at once.
    ensure!(
        installed == OPENCODE,
        "oc-slim works with opencode {OPENCODE} only, and {installed} is installed. To change that:\n\n  \
         opencode upgrade {OPENCODE}"
    );
    start(&Paths::from_env(Identity::Opencode)?, force, client).await?;
    // It finds the server by itself.
    Err(Command::new("opencode").args(rest).exec()).context("cannot start opencode")
}

/// Which opencode is installed.
fn version() -> Result<String> {
    let output = match Command::new("opencode").arg("--version").stdin(Stdio::null()).output() {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            bail!(
                "opencode is not installed, or not on the PATH. oc-slim has no interface of its own and uses that one. \
                 To install it:\n\n  \
                 curl -fsSL https://opencode.ai/v2/install | bash -s -- --version {OPENCODE}"
            )
        }
        output => output.context("cannot start opencode")?,
    };
    let text = String::from_utf8_lossy(&output.stdout);
    Ok(text.split_whitespace().last().unwrap_or("an unknown version").trim_start_matches('v').to_owned())
}

/// Starts the server in the background, unless it runs already.
async fn start(paths: &Paths, force: bool, client: &reqwest::Client) -> Result<()> {
    if service::find(&paths.entry, client).await.is_some() {
        return Ok(());
    }
    fs::create_dir_all(paths.entry.parent().context("no state folder")?)?;
    // Of two interfaces that open at the same moment, one starts the server and the other one waits for it.
    let lock = File::create(paths.entry.with_extension("lock"))?;
    lock.lock()?;
    if service::find(&paths.entry, client).await.is_some() {
        return Ok(());
    }

    // Only for the user, whose work it may mention.
    let log = paths.entry.with_extension("log");
    let output = OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&log)?;
    let mut child = Command::new(std::env::current_exe()?)
        .args(["serve", "--as-opencode"])
        .args(force.then_some("--force"))
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output)
        // Ctrl+C in the interface, and closing its window, are not meant for the server.
        .process_group(0)
        .spawn()
        .context("cannot start the server")?;
    let deadline = Instant::now() + START;
    loop {
        if service::find(&paths.entry, client).await.is_some() {
            warn(paths);
            return Ok(());
        }
        if child.try_wait()?.is_some() {
            bail!("the server did not start:\n{}", fs::read_to_string(&log).unwrap_or_default().trim());
        }
        if Instant::now() > deadline {
            child.kill()?;
            bail!("the server does not answer. {} says why", log.display());
        }
        sleep(Duration::from_millis(20)).await;
    }
}

/// Ends the server, however it was started.
pub async fn stop(client: &reqwest::Client) -> Result<()> {
    match service::stop(&Paths::from_env(Identity::Opencode)?.entry, client).await? {
        true => println!("oc-slim has stopped, and opencode is itself again"),
        false => println!("oc-slim is not running"),
    }
    Ok(())
}
