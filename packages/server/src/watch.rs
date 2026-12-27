//! Watches folders and tells where something changed in them.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, DebouncedEventBatch, Debouncer, new_debouncer};
use tokio::sync::broadcast;

const QUIET: Duration = Duration::from_millis(100);

/// The places that changed. None at all means that it could be anywhere.
pub type Changes = Arc<[PathBuf]>;

pub struct Watcher {
    inner: Mutex<Inner>,
    changes: broadcast::Sender<Changes>,
}

struct Inner {
    debouncer: Debouncer<RecommendedWatcher>,
    /// The folders, and whether everything below them counts as well.
    watched: BTreeMap<PathBuf, bool>,
}

impl Watcher {
    pub fn new() -> anyhow::Result<Arc<Self>> {
        let (changes, _) = broadcast::channel(64);
        let tell = changes.clone();
        let debouncer = new_debouncer(QUIET, move |result: DebounceEventResult| {
            let places = match result {
                Ok(DebouncedEventBatch::Events(events)) => events.into_iter().map(|event| event.path).collect(),
                _ => Changes::default(),
            };
            // Fails only when nobody listens.
            let _ = tell.send(places);
        })?;
        Ok(Arc::new(Self { inner: Mutex::new(Inner { debouncer, watched: BTreeMap::new() }), changes }))
    }

    pub fn changes(&self) -> broadcast::Receiver<Changes> {
        self.changes.subscribe()
    }

    /// Watches these folders as well. They have to exist; the flag says whether everything below counts.
    pub fn add(&self, folders: impl IntoIterator<Item = (PathBuf, bool)>) {
        let mut inner = self.inner.lock().unwrap();
        // A folder that was deleted is a new one when it comes back.
        inner.watched.retain(|folder, _| folder.is_dir());
        let mut is_new = false;
        for (folder, deep) in folders {
            if inner.watched.get(&folder).is_some_and(|known| *known || !deep) {
                continue;
            }
            let mode = if deep { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
            match inner.debouncer.watcher().watch(&folder, mode) {
                Ok(()) => {
                    inner.watched.insert(folder, deep);
                    is_new = true;
                }
                Err(error) => tracing::warn!(folder = %folder.display(), %error, "cannot watch a folder"),
            }
        }
        if is_new {
            // Something may have changed between reading the files and watching them.
            let changes = self.changes.clone();
            tokio::spawn(async move {
                tokio::time::sleep(QUIET).await;
                let _ = changes.send(Changes::default());
            });
        }
    }
}

/// Waits for the next change. When too many came at once, it could have been anywhere.
pub async fn next(changes: &mut broadcast::Receiver<Changes>) -> Option<Changes> {
    match changes.recv().await {
        Ok(places) => Some(places),
        Err(broadcast::error::RecvError::Lagged(_)) => Some(Changes::default()),
        Err(broadcast::error::RecvError::Closed) => None,
    }
}

/// Whether one of the changes is in `folder`, or may have brought it or taken it away.
pub fn concerns(changes: &[PathBuf], folder: &Path) -> bool {
    changes.is_empty() || changes.iter().any(|place| place.starts_with(folder) || folder.starts_with(place))
}
