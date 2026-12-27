//! Tells clients when the agents, commands or skills of a folder change, so that they read the list again.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::json;
use tokio::sync::broadcast;

use crate::config::{Config, Entry};
use crate::event::{Bus, Event};
use crate::paths::Paths;
use crate::project::Location;
use crate::watch::{self, Changes, Watcher};
use crate::{agent, command, skill};

const KINDS: [&str; 3] = ["agent.updated", "command.updated", "skill.updated"];

pub struct Lists {
    paths: Paths,
    bus: Bus,
    config: Arc<Config>,
    watcher: Arc<Watcher>,
    /// The folders of which a client has read a list.
    known: Mutex<HashMap<String, Known>>,
}

struct Known {
    /// Where the files are. Not all of these folders exist.
    folders: Vec<PathBuf>,
    /// What the lists were like, in the order of `KINDS`.
    marks: [u64; 3],
}

impl Lists {
    pub fn new(paths: Paths, bus: Bus, config: Arc<Config>, watcher: Arc<Watcher>) -> Arc<Self> {
        let lists = Arc::new(Self { paths, bus, config, watcher, known: Mutex::default() });
        let (this, mut changes, mut events) = (Arc::downgrade(&lists), lists.watcher.changes(), lists.bus.subscribe());
        tokio::spawn(async move {
            loop {
                let changes = tokio::select! {
                    changes = watch::next(&mut changes) => changes,
                    event = events.recv() => match event {
                        Ok(event) if event.kind == "config.updated" => Some(Changes::default()),
                        Ok(_) => continue,
                        Err(broadcast::error::RecvError::Lagged(_)) => Some(Changes::default()),
                        Err(broadcast::error::RecvError::Closed) => None,
                    },
                };
                let (Some(lists), Some(changes)) = (this.upgrade(), changes) else { return };
                lists.check(&changes).await;
            }
        });
        lists
    }

    /// A client is about to read a list of this folder. From now on it hears of changes.
    pub fn follow(&self, location: &Location, entries: &[Entry]) {
        if self.known.lock().unwrap().contains_key(&location.directory) {
            return;
        }
        let known = self.look(&location.directory, entries);
        self.known.lock().unwrap().entry(location.directory.clone()).or_insert(known);
    }

    async fn check(&self, changes: &Changes) {
        let concerned = |known: &Known| known.folders.iter().any(|folder| watch::concerns(changes, folder));
        let directories: Vec<_> = {
            let known = self.known.lock().unwrap();
            known.iter().filter(|(_, known)| concerned(known)).map(|(directory, _)| directory.clone()).collect()
        };
        for directory in directories {
            let Ok(entries) = self.config.entries(&directory).await else {
                self.known.lock().unwrap().remove(&directory);
                continue;
            };
            let new = self.look(&directory, &entries);
            let marks = new.marks;
            let Some(old) = self.known.lock().unwrap().insert(directory.clone(), new) else { continue };
            for ((kind, old), new) in KINDS.into_iter().zip(old.marks).zip(marks) {
                if old != new {
                    let location = Location { directory: directory.clone() };
                    self.bus.publish(Event::new(kind, json!({})).at(location));
                }
            }
        }
    }

    /// Reads the lists, and watches the folders they come from.
    fn look(&self, directory: &str, entries: &[Entry]) -> Known {
        let here = Path::new(directory);
        let settings = entries.iter().filter_map(|entry| match entry {
            Entry::Directory { path } => Some(path),
            Entry::Document { .. } => None,
        });
        let names = agent::FOLDERS.iter().chain(&command::FOLDERS);
        let mut folders: Vec<_> = settings.flat_map(|path| names.clone().map(|name| path.join(name))).collect();
        folders.extend(skill::folders(entries, &self.paths, here));
        let folders: Vec<_> = folders.iter().map(|folder| real(folder)).collect();
        // The folder above tells when one of them comes or goes.
        self.watcher.add(folders.iter().flat_map(|folder| {
            let above = folder.ancestors().skip(1).find(|above| above.is_dir());
            let itself = folder.is_dir().then(|| (folder.clone(), true));
            itself.into_iter().chain(above.map(|above| (above.to_owned(), false)))
        }));
        let marks = [
            mark(agent::all(entries, &self.paths.home).values()),
            mark(command::all(entries, here, vec![]).values()),
            mark(skill::all(entries, &self.paths, here).values()),
        ];
        Known { folders, marks }
    }
}

/// The folder without links, also when the last parts of it do not exist yet.
fn real(folder: &Path) -> PathBuf {
    let existing = folder.ancestors().find_map(|above| Some((above, above.canonicalize().ok()?)));
    match existing {
        Some((above, real)) => folder.strip_prefix(above).map(|rest| real.join(rest)).unwrap_or(real),
        None => folder.to_owned(),
    }
}

/// Changes with the items and with their order.
fn mark(items: impl Iterator<Item = impl std::fmt::Debug>) -> u64 {
    let mut hasher = DefaultHasher::new();
    items.for_each(|item| format!("{item:?}").hash(&mut hasher));
    hasher.finish()
}
