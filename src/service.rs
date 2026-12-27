//! Lets clients on this computer find the server: a file in the state folder says where it listens and what its password
//! is.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_with::skip_serializing_none;
use tokio::time::{Instant, sleep};

/// How long the server may take to answer, and to end.
const ANSWER: Duration = Duration::from_secs(2);
const END: Duration = Duration::from_millis(11_500);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_belongs_to_one_server() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let file = folder.join("state/service.json");
        let first = Registration::new(&file, "1", "http://127.0.0.1:1", "a").unwrap();
        assert!(first.stands());
        let second = Registration::new(&file, "1", "http://127.0.0.1:2", "b").unwrap();
        assert!(!first.stands());
        drop(first);
        assert!(second.stands());
        drop(second);
        assert!(!file.exists());
        fs::remove_dir_all(folder).unwrap();
    }
}
