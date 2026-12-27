//! Keeps the list of all models up to date.

use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use reqwest::StatusCode;
use reqwest::header::{ETAG, IF_NONE_MATCH};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::Catalog;
use super::catalog::Picky;
use super::lists::Lists;
use super::shelf::Shelf;
use super::workspace::Workspace;
use crate::account::store::Store;
use crate::config::Entry;
use crate::db::Database;
use crate::error::Result;
use crate::event::{Bus, Event};
use crate::paths::Paths;
use crate::session::Model;

const ADDRESS: &str = "https://models.opencode.ai/experimental/v2.0/api.json\
    ?type=chat,decision,image,video,realtime,embedding,transcription,speech";
const PAUSE: Duration = Duration::from_secs(5 * 60);

/// Everything that decides which models there are.
pub struct Models {
    shelf: RwLock<Arc<Shelf>>,
    /// Where the newest list is kept for the next start.
    file: PathBuf,
    home: PathBuf,
    db: Database,
    bus: Bus,
    pub accounts: Arc<Store>,
    workspace: Workspace,
    lists: Lists,
    pub client: reqwest::Client,
    picky: Picky,
}

impl Models {
    pub fn new(paths: &Paths, db: Database, bus: Bus, accounts: Arc<Store>, client: reqwest::Client) -> Self {
        let file = paths.data.join("models.bin");
        // A list of an older version of this server may not fit any more. The next one will.
        let stored = std::fs::read(&file).ok().and_then(|packed| Shelf::unpack(packed).ok());
        let shelf = RwLock::new(Arc::new(stored.unwrap_or_else(Shelf::bundled)));
        let workspace = Workspace::new(accounts.clone(), client.clone());
        let (home, lists, picky) = (paths.home.clone(), Lists::new(client.clone()), Picky::default());
        Self { shelf, file, home, db, bus, accounts, workspace, lists, client, picky }
    }

    /// What can be used with these settings.
    pub async fn catalog(&self, entries: &[Entry]) -> Result<Catalog> {
        let recent = |db: &rusqlite::Connection| {
            let query = "SELECT model FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL
                         AND model IS NOT NULL ORDER BY time_updated DESC LIMIT 1";
            let model: Option<Value> = db.query_row(query, [], |row| row.get(0)).optional()?;
            Ok(model.and_then(|model| serde_json::from_value::<Model>(model).ok()))
        };
        let recent = self.db.read(recent).await?;
        let offer = self.workspace.offer().await;
        let shelf = self.shelf.read().unwrap().clone();
        let mut catalog = Catalog::new(entries, shelf, self.accounts.all(), offer, recent, self.home.clone());
        catalog.picky = self.picky.clone();
        catalog.listed = self.lists.at(catalog.places()).await;
        Ok(catalog)
    }

    /// Notices when the workspace of the user or an address gets or loses models.
    pub async fn follow_providers(self: Arc<Self>, stop: CancellationToken) {
        let workspace = async {
            loop {
                self.announce(self.workspace.renew().await);
            }
        };
        let lists = async {
            loop {
                self.announce(self.lists.renew().await);
            }
        };
        tokio::select! {
            () = stop.cancelled() => {}
            () = workspace => {}
            () = lists => {}
        }
    }

    fn announce(&self, is_new: bool) {
        for kind in ["provider.updated", "model.updated"].into_iter().filter(|_| is_new) {
            self.bus.publish(Event::new(kind, json!({})));
        }
    }

    /// Looks for a newer list now and then.
    pub async fn follow(self: Arc<Self>, stop: CancellationToken) {
        let mut version = None;
        loop {
            match self.fetch(version.as_deref()).await {
                Ok(Some(new)) => version = new,
                Ok(None) => {}
                Err(error) => tracing::warn!(%error, "cannot get the list of models"),
            }
            tokio::select! {
                () = stop.cancelled() => return,
                () = tokio::time::sleep(PAUSE) => {}
            }
        }
    }

    /// Takes the list unless it is `known`, and returns its version.
    async fn fetch(&self, known: Option<&str>) -> anyhow::Result<Option<Option<String>>> {
        let mut request = self.client.get(ADDRESS).timeout(Duration::from_secs(10));
        if let Some(known) = known {
            request = request.header(IF_NONE_MATCH, known);
        }
        let answer = request.send().await?.error_for_status()?;
        if answer.status() == StatusCode::NOT_MODIFIED {
            return Ok(None);
        }
        let version = answer.headers().get(ETAG).and_then(|version| version.to_str().ok()).map(str::to_owned);
        let text = answer.text().await?;
        let packed = tokio::task::spawn_blocking(move || Shelf::pack(&text)).await??;
        let shelf = Shelf::unpack(packed.clone())?;
        if self.shelf.read().unwrap().is_same(&shelf) {
            return Ok(Some(version));
        }
        *self.shelf.write().unwrap() = Arc::new(shelf);
        let file = self.file.with_extension("new");
        tokio::fs::write(&file, packed).await?;
        tokio::fs::rename(&file, &self.file).await?;
        for kind in ["models-dev.refreshed", "integration.updated", "provider.updated", "model.updated"] {
            self.bus.publish(Event::new(kind, json!({})));
        }
        Ok(Some(version))
    }
}
