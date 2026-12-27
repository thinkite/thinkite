//! Takes the files back to how they were before a message, and forgets the messages since then if the user goes on from
//! there.

use std::sync::Arc;

use indexmap::IndexMap;

use super::turns::rings;
use super::{Engine, Log};
use crate::config::Entry;
use crate::db::Write;
use crate::error::Result;
use crate::git::Repository;
use crate::project::{Location, Project};
use crate::session::change::record;
use crate::session::message::{self, Message};
use crate::session::{self, Change, Revert};

/// Where snapshots of a folder are kept.
pub(super) struct Source {
    pub project: Project,
    pub repository: Repository,
}

/// Forgets the messages that were taken back, if any were.
pub(super) fn commit(write: &mut Write, log: &Log) -> Result<()> {
    commit_at(write, &log.session, Some(log.location.clone()))
}

fn commit_at(write: &mut Write, session: &str, location: Option<Location>) -> Result<()> {
    match session::get(write, session)?.revert {
        Some(revert) => record(write, session, location, Change::Committed { to: revert.message }),
        None => Ok(()),
    }
}

/// Whether the settings want snapshots.
pub(super) fn is_wanted(entries: &[Entry]) -> bool {
    let wanted = entries.iter().rev().find_map(|entry| match entry {
        Entry::Document { info, .. } => info.snapshots,
        Entry::Directory { .. } => None,
    });
    wanted.unwrap_or(true)
}

impl Engine {
    /// Where the snapshots of this folder are. Nothing without git, or if the user does not want any.
    pub(super) async fn source(&self, location: &Location) -> Result<Option<Source>> {
        if !is_wanted(&self.config.entries(&location.directory).await?) {
            return Ok(None);
        }
        let project = self.projects.resolve(&location.directory).await?;
        Ok(self.projects.repository(&project).map(|repository| Source { project, repository }))
    }

    /// Takes everything back from the message `to` on. Until the user sends something, it can still be undone.
    pub async fn stage(self: &Arc<Self>, session: &str, to: String, with_files: bool) -> Result<Revert> {
        let log = self.log(session).await?;
        let _turn = self.rewinding.lock(session.to_owned()).await;
        let _kept = self.keep(session)?;
        let (id, wanted) = (log.session.clone(), to.clone());
        let read = move |db: &rusqlite::Connection| {
            let (boundary, _) = message::one(db, &id, &wanted)?;
            // What an answer has changed itself stays if one goes back to that answer.
            Ok((session::get(db, &id)?.revert, message::since(db, &id, boundary + 1)?))
        };
        let (before, messages) = self.db.read(read).await?;
        let undone = before.as_ref().and_then(|revert| revert.snapshot.clone());
        let mut plan: IndexMap<String, String> = IndexMap::new();
        for (_, message) in messages.into_iter().filter(|_| with_files) {
            let Message::Assistant(answer) = serde_json::from_value(message)? else { continue };
            let Some((start, files)) = answer.snapshot.and_then(|snapshot| snapshot.start.zip(snapshot.files)) else {
                continue;
            };
            for file in files {
                // Only the first step that touched it has seen it as it was.
                plan.entry(file).or_insert_with(|| start.clone());
            }
        }

        let source = self.source(&log.location).await?;
        let store = source.as_ref().map(|source| self.snapshots.store(&source.project.id, &source.repository));
        let original = match (&undone, &store) {
            (Some(undone), _) => Some(undone.clone()),
            (None, Some(store)) if with_files => self.snapshots.take(store).await,
            _ => None,
        };
        let mut restore = IndexMap::new();
        if let (Some(before), Some(original)) = (before, &original) {
            restore.extend(before.files.into_iter().flatten().map(|diff| (diff.file, original.clone())));
        }
        restore.extend(plan.clone());
        let mut files = vec![];
        if !restore.is_empty() {
            let store = store.as_ref().ok_or_else(|| anyhow::anyhow!("Snapshots are disabled"))?;
            self.snapshots.restore(store, &restore).await?;
            if let Some(original) = original.as_ref().filter(|_| with_files) {
                let now = self.snapshots.take(store).await.unwrap_or_else(|| original.clone());
                let touched: Vec<_> = plan.into_keys().collect();
                files = store.diff(original, &now, 3, Some(&touched)).await?;
            }
        }
        let revert = Revert { message: to, snapshot: original.filter(|_| with_files), files: Some(files) };
        log.tell(Change::Staged { revert: revert.clone() }).await?;
        Ok(revert)
    }

    /// Changes one's mind: the files are as they were before `stage`.
    pub async fn unstage(self: &Arc<Self>, session: &str) -> Result<()> {
        let log = self.log(session).await?;
        {
            let _turn = self.rewinding.lock(session.to_owned()).await;
            let _kept = self.keep(session)?;
            let Some(revert) = self.sessions.get(session).await?.revert else { return Ok(()) };
            let files = revert.files.unwrap_or_default();
            if let Some(original) = revert.snapshot.filter(|_| !files.is_empty()) {
                let source = self.source(&log.location).await?;
                let source = source.ok_or_else(|| anyhow::anyhow!("Snapshots are disabled"))?;
                let store = self.snapshots.store(&source.project.id, &source.repository);
                let files = files.into_iter().map(|diff| (diff.file, original.clone())).collect();
                self.snapshots.restore(&store, &files).await?;
            }
            log.tell(Change::Cleared {}).await?;
        }
        // Something may have come in while nobody listened. Whoever looks for it is in the way of the next undo.
        let id = log.session.clone();
        if self.db.read(move |db| rings(db, &id)).await? {
            self.wake(session);
        }
        Ok(())
    }

    /// Forgets for good what was taken back.
    pub async fn commit(self: &Arc<Self>, session: &str) -> Result<()> {
        let log = self.log(session).await?;
        let _turn = self.rewinding.lock(session.to_owned()).await;
        let _kept = self.keep(session)?;
        self.db.write(move |write| commit_at(write, &log.session, None)).await
    }
}
