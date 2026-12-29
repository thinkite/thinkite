//! Lets clients on this computer find the server: a file in the state folder says where it listens and what its password
//! is. There is one server for a user, however many programs come with one: `start` makes sure that it runs, and that it is
//! the newest.

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use reqwest::Method;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use tokio::time::{Instant, sleep};

use crate::autostart;

/// How long the server may take to answer, and to end.
const ANSWER: Duration = Duration::from_secs(2);
const END: Duration = Duration::from_millis(11_500);
/// How long it may take to start.
const START: Duration = Duration::from_secs(15);

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Info {
    id: Option<String>,
    version: Option<String>,
    url: String,
    pid: i32,
    password: Option<String>,
}

fn read(file: &Path) -> Option<Info> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

/// The entry of this server. It disappears together with the value.
pub struct Registration {
    file: PathBuf,
    info: Info,
}

impl Registration {
    pub fn new(file: &Path, version: &str, url: &str, password: &str) -> Result<Self> {
        let id = uuid::Uuid::new_v4().to_string();
        let info = Info {
            version: Some(version.to_owned()),
            url: url.to_owned(),
            pid: std::process::id().try_into()?,
            password: Some(password.to_owned()),
            id: Some(id.clone()),
        };
        fs::create_dir_all(file.parent().context("no state folder")?)?;
        // Readers see either the old entry or the new one. Only the user may read the password.
        let draft = file.with_extension(format!("json.{id}.tmp"));
        let mut open = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&draft)?;
        open.write_all(&serde_json::to_vec(&info)?)?;
        fs::rename(&draft, file)?;
        let last = Last { version: version.to_owned(), program: env::current_exe()? };
        fs::write(Last::file(file), serde_json::to_vec(&last)?)?;
        Ok(Self { file: file.to_owned(), info })
    }

    fn stands(&self) -> bool {
        read(&self.file).as_ref() == Some(&self.info)
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if self.stands() {
            // The next server replaces the entry anyway.
            let _ = fs::remove_file(&self.file);
        }
    }
}

/// The server that `file` names, if it is still there. Its number may belong to any other program by now, so it has to
/// answer for itself.
async fn find(file: &Path, client: &reqwest::Client) -> Option<Info> {
    let info = read(file)?;
    let request = client.get(format!("{}/api/info", info.url)).basic_auth("opencode", info.password.as_ref());
    let answer = request.timeout(ANSWER).send().await.ok()?.error_for_status().ok()?;
    let about: Value = answer.json().await.ok()?;
    (about["pid"] == info.pid).then_some(info)
}

/// The program that was the server last. It may be newer than the one that is asked to start it now.
#[derive(Serialize, Deserialize)]
struct Last {
    version: String,
    program: PathBuf,
}

impl Last {
    fn file(registration: &Path) -> PathBuf {
        registration.with_file_name("last.json")
    }

    /// The program to start instead of this one, which is `ours`.
    fn newer(registration: &Path, version: &str, ours: &Path) -> Option<PathBuf> {
        let last: Self = serde_json::from_slice(&fs::read(Self::file(registration)).ok()?).ok()?;
        let is_better = is_newer(&last.version, version) && last.program != ours && last.program.is_file();
        is_better.then_some(last.program)
    }
}

fn is_newer(one: &str, other: &str) -> bool {
    let (one, other) = (Version::parse(one).ok(), Version::parse(other).ok());
    match (one, other) {
        (Some(one), Some(other)) => one.cmp_precedence(&other).is_gt(),
        (one, _) => one.is_some(),
    }
}

/// Makes sure that a server runs which is at least as new as this program. An older one makes room, and what it was working
/// on goes on. Never goes back to an older version, whose program may not understand the data any more.
pub async fn start(file: &Path, version: &str, client: &reqwest::Client) -> Result<()> {
    let folder = file.parent().context("no state folder")?;
    fs::create_dir_all(folder)?;
    // Whoever else wants to start one waits, and then finds this one.
    let turn = File::create(folder.join("start.lock"))?;
    tokio::task::spawn_blocking(move || turn.lock().map(|()| turn)).await??;
    if let Some(running) = find(file, client).await {
        if !running.version.is_some_and(|running| is_newer(version, &running)) {
            return Ok(());
        }
        stop(file, client).await?;
    }
    let ours = env::current_exe()?;
    let program = Last::newer(file, version, &ours).unwrap_or(ours);
    launch(&program, file, client).await
}

/// What the server is working on goes on.
pub async fn restart(file: &Path, version: &str, client: &reqwest::Client) -> Result<()> {
    stop(file, client).await?;
    start(file, version, client).await
}

async fn launch(program: &Path, file: &Path, client: &reqwest::Client) -> Result<()> {
    if autostart::start(program) {
        let deadline = Instant::now() + START;
        while find(file, client).await.is_none() {
            ensure!(
                Instant::now() <= deadline,
                "the server did not start. `journalctl --user -u thinkite` may say why"
            );
            sleep(Duration::from_millis(20)).await;
        }
        return Ok(());
    }
    let log = file.with_file_name("server.log");
    let messages = OpenOptions::new().create(true).append(true).mode(0o600).open(&log)?;
    let mut server = Command::new(program);
    server.args(["serve", "--port", "0"]).current_dir(env::home_dir().context("no home folder")?);
    // Its first lines hold the password. It goes on when this program and its terminal are gone.
    server.stdin(Stdio::null()).stdout(Stdio::null()).stderr(messages).process_group(0);
    let mut server = server.spawn().with_context(|| format!("cannot start {}", program.display()))?;
    let deadline = Instant::now() + START;
    while find(file, client).await.is_none() {
        let ended = server.try_wait()?;
        let is_over = ended.is_some() || Instant::now() > deadline;
        ensure!(!is_over, "the server did not start. {} says why", log.display());
        sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}

/// Ends the server that `file` names. Tells whether there was one.
pub async fn stop(file: &Path, client: &reqwest::Client) -> Result<bool> {
    let Some(info) = find(file, client).await else { return Ok(false) };
    let pid = Pid::from_raw(info.pid);
    kill(pid, Signal::SIGTERM).context("cannot stop the server")?;
    let deadline = Instant::now() + END;
    // The entry goes last. Whoever started the server may not have asked how it ended, and then its process stays in the
    // list.
    while read(file).as_ref() == Some(&info) && kill(pid, None).is_ok() {
        ensure!(Instant::now() <= deadline, "the server (process {pid}) does not stop");
        sleep(Duration::from_millis(20)).await;
    }
    Ok(true)
}

/// The running server, for commands that leave the work to it. They are about one folder.
pub struct Server {
    info: Info,
    client: reqwest::Client,
    folder: PathBuf,
}

impl Server {
    /// The one that runs already, if there is one.
    pub async fn running(file: &Path, client: reqwest::Client) -> Option<Self> {
        let info = find(file, &client).await?;
        Some(Self { info, client, folder: env::current_dir().ok()? })
    }

    pub fn version(&self) -> &str {
        self.info.version.as_deref().unwrap_or("unknown")
    }

    /// Whichever runs is good enough.
    pub async fn find(file: &Path, version: &str, client: reqwest::Client, folder: PathBuf) -> Result<Self> {
        let info = match find(file, &client).await {
            Some(info) => info,
            None => {
                start(file, version, &client).await?;
                find(file, &client).await.context("the server is gone again")?
            }
        };
        Ok(Self { info, client, folder })
    }

    /// Sends a request to `/api/<path>`. The answer is what is in `data`, if there is such a thing.
    pub async fn ask(&self, method: Method, path: &[&str], body: Option<Value>) -> Result<Value> {
        let mut url = url::Url::parse(&self.info.url)?;
        url.path_segments_mut().ok().context("a strange address")?.push("api").extend(path);
        url.query_pairs_mut().append_pair("location[directory]", &self.folder.to_string_lossy());
        let mut request = self.client.request(method, url).basic_auth("opencode", self.info.password.as_ref());
        if let Some(body) = body {
            request = request.json(&body);
        }
        let answer = request.send().await.context("the server does not answer")?;
        let status = answer.status();
        let mut told: Value = serde_json::from_slice(&answer.bytes().await?).unwrap_or_default();
        if !status.is_success() {
            bail!("{}", told["message"].as_str().unwrap_or(status.as_str()));
        }
        Ok(match told.get_mut("data") {
            Some(data) => data.take(),
            None => told,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_belongs_to_one_server() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let file = folder.join("state/service.json");
        let first = Registration::new(&file, "1.0.0", "http://127.0.0.1:1", "a").unwrap();
        assert!(first.stands());
        let second = Registration::new(&file, "1.0.0", "http://127.0.0.1:2", "b").unwrap();
        assert!(!first.stands());
        drop(first);
        assert!(second.stands());
        drop(second);
        assert!(!file.exists());

        let ours = env::current_exe().unwrap();
        assert_eq!(Last::newer(&file, "0.9.0", Path::new("/elsewhere")), Some(ours.clone()));
        assert_eq!(Last::newer(&file, "0.9.0", &ours), None);
        assert_eq!(Last::newer(&file, "1.0.0", Path::new("/elsewhere")), None);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn versions_are_numbers_and_a_release_comes_after_its_trials() {
        assert!(is_newer("0.10.0", "0.9.3"));
        assert!(is_newer("1.0.0", "0.10.0"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(!is_newer("0.2.0-dev", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
        assert!(is_newer("0.7.0-alpha.1", "0.6.0"));
        assert!(is_newer("0.7.0-alpha.10", "0.7.0-alpha.9"));
        assert!(!is_newer("0.7.0-alpha.1", "0.7.0-alpha.1"));
        assert!(is_newer("0.7.0", "0.7.0-alpha.10"));
    }
}
