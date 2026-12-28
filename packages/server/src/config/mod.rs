//! The settings that apply in a folder, collected from the user's and the project's files.

mod edit;
mod files;
pub mod settings;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::json;

use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::model::custom::{Custom, is_custom};
use crate::paths::Paths;
use crate::project::{GLOBAL, Location, Projects};
use crate::watch::{self, Watcher};
pub use edit::Patch;
use files::{Files, Stamp};
use settings::Settings;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Entry {
    Document {
        #[serde(skip_serializing_if = "Option::is_none")]
        path: Option<PathBuf>,
        info: Box<Settings>,
    },
    /// A folder that may also hold agents, commands and skills.
    Directory { path: PathBuf },
}

pub struct Config {
    paths: Paths,
    projects: Arc<Projects>,
    bus: Bus,
    folders: Mutex<HashMap<String, Folder>>,
    watcher: Arc<Watcher>,
    /// Held while a settings file is changed, so that no change undoes another.
    editing: Mutex<()>,
}

/// The settings of one folder as last read.
struct Folder {
    files: Files,
    /// Everything that was read, to notice when it changes.
    read: Vec<(PathBuf, Stamp)>,
    entries: Arc<Vec<Entry>>,
}

impl Config {
    pub fn new(paths: Paths, projects: Arc<Projects>, bus: Bus, watcher: Arc<Watcher>) -> anyhow::Result<Arc<Self>> {
        std::fs::create_dir_all(&paths.config)?;
        let mut changes = watcher.changes();
        let config =
            Arc::new(Self { paths, projects, bus, folders: Mutex::default(), watcher, editing: Mutex::default() });
        let settings = Arc::downgrade(&config);
        tokio::spawn(async move {
            while watch::next(&mut changes).await.is_some() {
                let Some(config) = settings.upgrade() else { return };
                config.refresh();
            }
        });
        Ok(config)
    }

    /// The settings for `directory`, least important first.
    pub async fn entries(&self, directory: &str) -> Result<Arc<Vec<Entry>>> {
        if !Path::new(directory).is_dir() {
            return Err(Error::LocationNotFound(directory.to_owned()));
        }
        let project = self.projects.resolve(directory).await?;
        self.refresh();
        let mut folders = self.folders.lock().unwrap();
        let folder = folders.entry(directory.to_owned()).or_insert_with(|| {
            let folder = Folder::load(Files::new(&self.paths, Path::new(directory), &project.id));
            self.watch(&folder);
            folder
        });
        Ok(folder.entries.clone())
    }

    /// The providers in the user's own settings that they added by their address.
    pub fn endpoints(&self) -> BTreeMap<String, Custom> {
        let entries = Files::new(&self.paths, &self.paths.config, GLOBAL).load(&mut vec![]);
        let own = entries.iter().filter_map(|entry| match entry {
            Entry::Document { path: Some(path), info } if path.parent() == Some(&self.paths.config) => Some(info),
            _ => None,
        });
        let providers = own.filter_map(|info| info.providers.as_ref()?.as_object()).flatten();
        providers
            .filter(|(id, _)| is_custom(id))
            .filter_map(|(id, settings)| Some((id.clone(), Custom::read(settings)?)))
            .collect()
    }

    /// Changes the user's own settings file and keeps its comments and layout.
    pub fn update(&self, patch: &Patch) -> Result<()> {
        {
            let _alone = self.editing.lock().unwrap();
            edit::apply(&self.paths.config, patch)?;
        }
        self.refresh();
        Ok(())
    }

    /// Switches a tool server on or off in `file`, the settings file that has it.
    pub fn switch_server(&self, file: &Path, name: &str, is_on: bool) -> Result<()> {
        {
            let _alone = self.editing.lock().unwrap();
            edit::switch(file, name, is_on)?;
        }
        self.refresh();
        Ok(())
    }

    /// Reads again what changed since the last time, and tells about it.
    fn refresh(&self) {
        let mut folders = self.folders.lock().unwrap();
        for (directory, folder) in folders.iter_mut() {
            if folder.read.iter().all(|(file, stamp)| files::stamp(file) == *stamp) {
                continue;
            }
            let new = Folder::load(folder.files.clone());
            self.watch(&new);
            let changed = new.entries != folder.entries;
            *folder = new;
            if changed {
                // Providers and models depend on the settings.
                for kind in ["config.updated", "provider.updated", "model.updated"] {
                    let location = Location { directory: directory.clone() };
                    self.bus.publish(Event::new(kind, json!({})).at(location));
                }
            }
        }
    }

    fn watch(&self, folder: &Folder) {
        let places = folder.files.watched(folder.read.iter().map(|(file, _)| file.as_path()));
        self.watcher.add(places.into_iter().map(|place| (place, false)));
    }
}

impl Folder {
    fn load(files: Files) -> Self {
        let mut read = vec![];
        let entries = Arc::new(files.load(&mut read));
        Self { files, read, entries }
    }
}
