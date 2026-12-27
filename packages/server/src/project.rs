//! Finds out which project a folder belongs to. Working copies and clones of one repository share a project.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use tokio::process::Command;
use url::Url;

use crate::db::{Database, Write};
use crate::error::Result;
use crate::event::Event;
use crate::git::{Repository, real};
use crate::id;

/// The project of everything that has none.
pub const GLOBAL: &str = "global";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Location.PublicRef")]
pub struct Location {
    pub directory: String,
}

impl Location {
    /// `path` without `.`, `..` and a slash at the end. The folder does not have to exist.
    pub fn new(path: impl AsRef<Path>) -> Self {
        let mut clean = PathBuf::new();
        for part in path.as_ref().components() {
            match part {
                Component::ParentDir => drop(clean.pop()),
                Component::CurDir => {}
                part => clean.push(part),
            }
        }
        Self { directory: text(&clean) }
    }
}

#[derive(Debug, Clone)]
pub struct Project {
    pub id: String,
    /// The top folder of the working copy that was asked about.
    pub directory: PathBuf,
    /// The top folder of the main working copy.
    pub canonical: PathBuf,
    pub vcs: Option<&'static str>,
    /// The ID an older version gave this repository.
    previous: Option<String>,
}

impl Project {
    fn plain(directory: PathBuf) -> Self {
        Self { id: folder_id(&directory), canonical: directory.clone(), directory, vcs: None, previous: None }
    }
}

type Stamp = Vec<Option<(std::time::SystemTime, u64)>>;

pub struct Projects {
    db: Database,
    /// Asking git takes a few milliseconds, so answers are kept until the repository changes.
    known: Mutex<HashMap<PathBuf, (Repository, Stamp, Project)>>,
}

impl Projects {
    pub fn new(db: Database) -> Self {
        Self { db, known: Mutex::default() }
    }

    /// Finds the project of `directory` and remembers it in the database.
    pub async fn resolve(&self, directory: &str) -> Result<Project> {
        let project = self.discover(&real(Path::new(directory))).await;
        let stored = project.clone();
        self.db.write(move |write| store(write, &stored)).await?;
        Ok(project)
    }

    /// All projects, the one used last first. Those whose folders are gone are only listed when asked for.
    pub async fn list(&self, archived: bool) -> Result<Vec<Value>> {
        self.db
            .read(move |db| {
                let query = format!("{INFO} WHERE ?1 OR time_archived IS NULL ORDER BY time_active DESC, id");
                let mut statement = db.prepare_cached(&query)?;
                Ok(statement.query_map([archived], shown)?.collect::<Result<_, _>>()?)
            })
            .await
    }

    /// The git repository of a project that `resolve` has just found.
    pub fn repository(&self, project: &Project) -> Option<Repository> {
        let known = self.known.lock().unwrap();
        known.values().map(|(repository, ..)| repository).find(|found| found.worktree == project.directory).cloned()
    }

    async fn discover(&self, directory: &Path) -> Project {
        for folder in directory.ancestors() {
            if folder.join(".git").exists() {
                if let Some(project) = self.git_project(folder).await {
                    return project;
                }
                break;
            }
            if folder.join(".hg").exists() {
                return hg_project(folder).await;
            }
        }
        Project::plain(directory.to_owned())
    }

    async fn git_project(&self, folder: &Path) -> Option<Project> {
        let known = self.known.lock().unwrap().get(folder).cloned();
        if let Some((repository, stamp, project)) = known
            && repository.stamp() == stamp
        {
            return Some(project);
        }
        let repository = Repository::open(folder).await?;
        let stamp = repository.stamp();
        let canonical = repository.main_worktree().await;
        let previous = saved_id(&repository.common_dir);
        let id = match repository.remote().await.as_deref().and_then(address) {
            Some(address) => hash(&format!("git-remote:{address}")),
            None => match previous.clone() {
                Some(id) => id,
                None => repository.first_commit().await.unwrap_or_else(|| folder_id(&real(&canonical))),
            },
        };
        let project = Project { id, directory: repository.worktree.clone(), canonical, vcs: Some("git"), previous };
        self.known.lock().unwrap().insert(folder.to_owned(), (repository, stamp, project.clone()));
        Some(project)
    }
}

async fn hg_project(folder: &Path) -> Project {
    let previous = saved_id(&folder.join(".hg"));
    let first = async {
        let args = ["log", "-r", "roots(all())", "-T", "{node}\n"];
        let output = Command::new("hg").args(args).current_dir(folder).env("HGPLAIN", "1").output().await.ok()?;
        String::from_utf8(output.stdout).ok()?.lines().min().map(str::to_owned)
    };
    let id = match previous.clone() {
        Some(id) => id,
        None => first.await.unwrap_or_else(|| folder_id(folder)),
    };
    Project { id, vcs: Some("hg"), previous, ..Project::plain(folder.to_owned()) }
}

fn store(write: &mut Write, project: &Project) -> Result<()> {
    let now = id::now();
    let canonical: Option<String> =
        write.query_row("SELECT worktree FROM project WHERE id = ?1", [&project.id], |row| row.get(0)).optional()?;
    write.execute(
        "INSERT INTO project (id, worktree, vcs, time_created, time_updated, time_active, sandboxes)
         VALUES (?1, ?2, ?3, ?4, ?4, ?4, '[]')
         ON CONFLICT (id) DO UPDATE SET vcs = excluded.vcs, time_updated = excluded.time_updated
         WHERE vcs IS NOT excluded.vcs",
        params![project.id, text(&project.canonical), project.vcs, now],
    )?;
    let back = write.execute(
        "UPDATE project SET time_archived = NULL WHERE id = ?1 AND time_archived IS NOT NULL",
        [&project.id],
    )? > 0;
    // Clones share a project. The first one stays the main one for as long as it exists.
    let moved = canonical.is_some_and(|old| old != text(&project.canonical) && !Path::new(&old).exists());
    if moved {
        write.execute(
            "UPDATE project SET worktree = ?2, time_updated = ?3 WHERE id = ?1",
            params![project.id, text(&project.canonical), now],
        )?;
    }
    if back || moved {
        let data = info(write, &project.id)?;
        write.announce(Event::new("project.updated", data));
    }
    let Some(vcs) = project.vcs else { return Ok(()) };
    store_folder(write, project, &project.canonical, None)?;
    if project.directory != project.canonical {
        store_folder(write, project, &project.directory, Some(vcs))?;
    }
    Ok(())
}

/// Notes a working copy. The first time, sessions that ran there before it was known move over to the project.
fn store_folder(write: &mut Write, project: &Project, folder: &Path, strategy: Option<&str>) -> Result<()> {
    let new = write.execute(
        "INSERT INTO worktree (project_id, directory, strategy, time_created) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT DO NOTHING",
        params![project.id, text(folder), strategy, id::now()],
    )? > 0;
    if !new {
        return Ok(());
    }
    let before = folder_id(&real(folder));
    let previous = project.previous.clone().unwrap_or(if project.id == before { GLOBAL.to_owned() } else { before });
    let adopted = projects_inside(write, folder, &project.id)?;
    let mut data = json!({"projectID": project.id, "directory": text(folder), "previous": previous});
    if !adopted.is_empty() {
        data["adopted"] = json!(adopted);
    }
    write.record(&project.id, 1, Event::new("worktree.resolved", data))?;

    let mut sessions = write.prepare(
        "SELECT s.id, s.project_id, s.directory, p.worktree FROM session_v2 s JOIN project p ON p.id = s.project_id
         WHERE s.project_id <> ?1",
    )?;
    let rows = sessions.query_map([&project.id], |row| <(String, String, String, String)>::try_from(row))?;
    for row in rows {
        let (session, owner, directory, worktree) = row?;
        let inside = adopted.contains(&owner);
        if !inside && owner != previous && owner != GLOBAL {
            continue;
        }
        let directory = PathBuf::from(if inside { worktree } else { directory });
        if directory.starts_with(folder) {
            write.execute(
                "UPDATE session_v2 SET project_id = ?2, path = ?3 WHERE id = ?1",
                params![session, project.id, relative(folder, &directory)],
            )?;
        }
    }
    Ok(())
}

/// Projects made for folders below `folder` before it became a repository.
fn projects_inside(write: &Write, folder: &Path, own: &str) -> Result<Vec<String>> {
    let mut plain = write.prepare("SELECT id, worktree FROM project WHERE vcs IS NULL AND id <> ?1")?;
    let rows = plain.query_map([own], |row| <(String, String)>::try_from(row))?;
    let mut inside = vec![];
    for row in rows {
        let (id, worktree) = row?;
        let marked = |at: &&Path| at.join(".git").exists() || at.join(".hg").exists();
        if Path::new(&worktree).starts_with(folder) && Path::new(&worktree).ancestors().find(marked) == Some(folder) {
            inside.push(id);
        }
    }
    Ok(inside)
}

const INFO: &str = "SELECT id, worktree, vcs, name, icon_url, icon_url_override, icon_color, commands, time_created,
    time_updated, time_active, time_archived, sandboxes FROM project";

fn info(write: &Write, id: &str) -> Result<Value> {
    Ok(write.query_row(&format!("{INFO} WHERE id = ?1"), [id], shown)?)
}

/// A project the way clients see it.
fn shown(row: &Row) -> rusqlite::Result<Value> {
    let field = |name: &str| row.get::<_, Option<String>>(name).map(|value| value.map(Value::from));
    let time = |name: &str| row.get::<_, Option<i64>>(name).map(|value| value.map(Value::from));
    let parsed = |name: &str| row.get::<_, Option<Value>>(name);
    let icon = object([
        ("url", field("icon_url")?),
        ("override", field("icon_url_override")?),
        ("color", field("icon_color")?),
    ]);
    let time = object([
        ("created", time("time_created")?),
        ("updated", time("time_updated")?),
        ("active", time("time_active")?),
        ("archived", time("time_archived")?),
    ]);
    Ok(object([
        ("id", field("id")?),
        ("canonical", field("worktree")?),
        ("vcs", field("vcs")?),
        ("name", field("name")?),
        ("icon", Some(icon).filter(|icon| icon != &json!({}))),
        ("commands", parsed("commands")?),
        ("time", Some(time)),
        ("sandboxes", parsed("sandboxes")?),
    ]))
}

fn object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    fields.into_iter().filter_map(|(key, value)| Some((key.to_owned(), value?))).collect::<Map<_, _>>().into()
}

fn folder_id(folder: &Path) -> String {
    hash(&format!("directory:{}", folder.display()))
}

fn hash(text: &str) -> String {
    Sha1::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The ID that earlier versions left in the repository.
fn saved_id(store: &Path) -> Option<String> {
    let id = fs::read_to_string(store.join("opencode")).ok()?.trim().to_owned();
    (!id.is_empty() && !id.contains(char::is_control)).then_some(id)
}

/// Host and path of a repository address, so that https and ssh addresses of one repository are equal.
fn address(remote: &str) -> Option<String> {
    static SCP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[^@/:]+@)?([^/:]+):(.+)$").unwrap());
    let (host, path) = match Url::parse(remote) {
        Ok(url) if url.scheme() == "file" => return None,
        Ok(url) => (url.host_str()?.to_owned(), url.path().to_owned()),
        Err(_) => SCP.captures(remote).map(|parts| (parts[1].to_owned(), parts[2].to_owned()))?,
    };
    let path = path.trim_start_matches('/');
    let path = path.strip_suffix('/').unwrap_or(path);
    let path = path.strip_suffix(".git").unwrap_or(path).trim_end_matches('/');
    (!path.is_empty()).then(|| format!("{}/{path}", host.to_lowercase()))
}

/// The way from `base` to `path`, with `..` where needed.
pub fn relative(base: &Path, path: &Path) -> String {
    let shared = base.components().zip(path.components()).take_while(|(a, b)| a == b).count();
    let up = base.components().skip(shared).map(|_| Component::ParentDir);
    text(&up.chain(path.components().skip(shared)).collect::<PathBuf>())
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_of_one_repository_are_equal() {
        for remote in [
            "https://user@GitHub.com/me/thing.git",
            "git@github.com:me/thing.git",
            "ssh://git@github.com/me/thing/",
            "https://github.com/me/thing",
        ] {
            assert_eq!(address(remote).as_deref(), Some("github.com/me/thing"), "{remote}");
        }
        assert_eq!(address("file:///me/thing.git"), None);
        assert_eq!(address("/me/thing.git"), None);
    }

    #[test]
    fn paths() {
        assert_eq!(Location::new("/a/./b/../c/").directory, "/a/c");
        assert_eq!(relative(Path::new("/a/b"), Path::new("/a/b/c")), "c");
        assert_eq!(relative(Path::new("/a/b"), Path::new("/a/d")), "../d");
        assert_eq!(relative(Path::new("/a"), Path::new("/a")), "");
    }
}
