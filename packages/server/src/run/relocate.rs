//! Lets a session go on in another folder.

use std::path::Path;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::to_value;

use super::{Engine, ring};
use crate::error::{Error, Result};
use crate::id;
use crate::project::{Location, relative};
use crate::session::Change;
use crate::session::change::{Place, record};
use crate::session::inbox::{self, Delivery, Item};

impl Engine {
    /// A session at rest moves at once. One that is worked on moves before its next step. Its subagents in the same
    /// folder come along.
    pub async fn relocate(self: &Arc<Self>, session: &str, folder: &str, delivery: Delivery) -> Result<()> {
        let log = self.log(session).await?;
        let place = self.place(&log.location, folder).await?;
        let gone = !Path::new(&log.location.directory).is_dir();
        let (from, to) = (log.location.directory.clone(), place.location.directory.clone());
        let engine = self.clone();
        let write = move |write: &mut crate::db::Write| {
            // Asked in here, because nobody can begin with new messages in the meantime.
            if engine.turns.is_busy(&log.session) && !gone {
                let item = Item { kind: inbox::MOVE.to_owned(), payload: to_value(place)?, delivery };
                record(write, &log.session, None, Change::Enqueued { id: id::ascending("msg"), item })?;
                ring(write, &log.session)?;
                return Ok(());
            }
            // Only the last of several moves counts.
            let waiting = inbox::list(write, &log.session)?;
            for old in waiting.into_iter().filter(|waiting| waiting.item.kind == inbox::MOVE) {
                log.record(write, Change::Cancelled { id: old.id })?;
            }
            record(write, &log.session, None, Change::Moved(place))
        };
        self.db.write(write).await?;
        self.search.forget(session);
        self.wake(session);

        for child in self.sessions.children_in(session, &from).await? {
            if let Err(error) = self.relocate_child(&child, &to, delivery).await {
                tracing::warn!(child, %error, "a subagent did not move along");
            }
        }
        Ok(())
    }

    /// A function that calls itself has to put its future on the heap.
    fn relocate_child<'a>(
        self: &'a Arc<Self>,
        session: &'a str,
        folder: &'a str,
        delivery: Delivery,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(self.relocate(session, folder, delivery))
    }

    /// `folder` as seen from `here`, which may also start with `~`.
    async fn place(&self, here: &Location, folder: &str) -> Result<Place> {
        let folder = folder.trim();
        let path = match folder.strip_prefix('~') {
            Some("") => self.paths.home.clone(),
            Some(rest) if rest.starts_with('/') => self.paths.home.join(&rest[1..]),
            _ => Path::new(&here.directory).join(folder),
        };
        let location = Location::new(path);
        let directory = &location.directory;
        let info = tokio::fs::metadata(directory).await;
        let info = info.map_err(|_| Error::Refused(format!("Directory does not exist: {directory}")))?;
        if !info.is_dir() {
            return Err(Error::Refused(format!("Not a directory: {directory}")));
        }
        let unavailable = |_| Error::Refused(format!("Directory is unavailable: {directory}"));
        self.config.entries(directory).await.map_err(unavailable)?;
        let project = self.projects.resolve(directory).await?;
        let subpath = relative(&project.directory, Path::new(directory));
        Ok(Place { project: project.id, subpath, location })
    }
}
