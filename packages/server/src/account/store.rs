//! The accounts themselves: one key or token for each provider and tool server.

use std::collections::HashSet;
use std::sync::{Arc, RwLock};

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use crate::db::{Database, Write};
use crate::error::Result;
use crate::event::Event;
use crate::id;

const HOST: &str = "login.host";
const REGISTERED: &str = "login.chatgpt";

#[derive(Debug, Clone, PartialEq)]
pub struct Credential {
    pub id: String,
    pub integration: String,
    pub label: String,
    pub secret: Secret,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Secret {
    Key {
        key: String,
    },
    OAuth {
        #[serde(rename = "methodID")]
        method: String,
        refresh: String,
        access: String,
        /// In milliseconds.
        expires: i64,
        metadata: Option<Map<String, Value>>,
    },
}

impl Secret {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Key { .. } => "key",
            Self::OAuth { .. } => "oauth",
        }
    }
}

/// The accounts in the database. A copy stays in memory, because every question about models needs them.
pub struct Store {
    db: Database,
    /// Held by who gets new tokens for an account that takes the old ones only once.
    pub renewing: tokio::sync::Mutex<()>,
    known: RwLock<Arc<Vec<Credential>>>,
}

impl Store {
    pub async fn open(db: Database) -> Result<Self> {
        let known = RwLock::new(Arc::new(db.read(all).await?));
        Ok(Self { db, renewing: Default::default(), known })
    }

    /// Notices what another process has changed.
    pub async fn reread(&self) -> Result<()> {
        let known = self.db.read(all).await?;
        *self.known.write().unwrap() = Arc::new(known);
        Ok(())
    }

    /// What login servers know this computer by.
    pub async fn host(&self) -> Result<String> {
        let host = |write: &mut Write| {
            let query = "INSERT OR IGNORE INTO kv (key, value, time_created, time_updated) VALUES (?1, ?2, ?3, ?3)";
            write.execute(query, params![HOST, json!(uuid::Uuid::new_v4()), id::now()])?;
            let host: Value = write.query_row("SELECT value FROM kv WHERE key = ?1", [HOST], |row| row.get(0))?;
            Ok(host.as_str().unwrap_or_default().to_owned())
        };
        self.db.write(host).await
    }

    /// The name that ChatGPT gave this computer, if the last login was finished. It is gone afterwards.
    pub async fn take_registered(&self) -> Result<Option<String>> {
        let take = |write: &mut Write| {
            let query = "DELETE FROM kv WHERE key = ?1 RETURNING value";
            let known: Option<Value> = write.query_row(query, [REGISTERED], |row| row.get(0)).optional()?;
            Ok(known.and_then(|known| Some(known.as_str()?.to_owned())))
        };
        self.db.write(take).await
    }

    pub async fn keep_registered(&self, name: &str) -> Result<()> {
        let name = json!(name);
        let keep = move |write: &mut Write| {
            let query = "REPLACE INTO kv (key, value, time_created, time_updated) VALUES (?1, ?2, ?3, ?3)";
            write.execute(query, params![REGISTERED, name, id::now()])?;
            Ok(())
        };
        self.db.write(keep).await
    }

    pub fn all(&self) -> Arc<Vec<Credential>> {
        self.known.read().unwrap().clone()
    }

    async fn change<T: Send + 'static>(
        &self,
        change: impl FnOnce(&mut Write) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let change = move |write: &mut Write| {
            let result = change(write)?;
            Ok((result, all(write)?))
        };
        let (result, known) = self.db.write(change).await?;
        *self.known.write().unwrap() = Arc::new(known);
        Ok(result)
    }

    /// Adds an account, in the place of the one that was there. Without a label it is called like the integration.
    pub async fn create(&self, integration: &str, name: &str, label: Option<String>, secret: Secret) -> Result<()> {
        let (integration, label) = (integration.to_owned(), label.unwrap_or_else(|| name.to_owned()));
        let id = id::ascending("cred");
        self.change(move |write| {
            let now = id::now();
            write.execute("DELETE FROM credential WHERE integration_id = ?1", [&integration])?;
            write.execute(
                "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)",
                params![id, integration, label, serde_json::to_value(&secret)?, now],
            )?;
            updated(write, &integration, &id);
            switched(write, &integration, Some(&id));
            Ok(())
        })
        .await
    }

    /// Replaces a token that was renewed. Nobody has to know.
    pub async fn renew(&self, id: String, secret: Secret) -> Result<()> {
        self.change(move |write| {
            let query = "UPDATE credential SET value = ?1, time_updated = ?2 WHERE id = ?3";
            write.execute(query, params![serde_json::to_value(&secret)?, id::now(), id])?;
            Ok(())
        })
        .await
    }

    pub async fn remove(&self, id: String) -> Result<()> {
        let Some(own) = self.all().iter().find(|one| one.id == id).cloned() else { return Ok(()) };
        self.change(move |write| {
            write.execute("DELETE FROM credential WHERE integration_id = ?1", [&own.integration])?;
            updated(write, &own.integration, &own.id);
            switched(write, &own.integration, None);
            Ok(())
        })
        .await
    }
}

fn all(db: &rusqlite::Connection) -> Result<Vec<Credential>> {
    let read = |row: &Row| Ok((row.get("id")?, row.get("integration_id")?, row.get("label")?, row.get("value")?));
    let query = "SELECT * FROM credential WHERE integration_id IS NOT NULL
                 ORDER BY active DESC, time_created DESC, id DESC";
    let rows = db.prepare_cached(query)?.query_map([], read)?.collect::<Result<Vec<_>, _>>()?;
    let fits = |(id, integration, label, secret): (String, _, _, Value)| {
        let secret = serde_json::from_value(secret);
        let secret = secret.inspect_err(|error| tracing::warn!(id, %error, "an account cannot be read"));
        Some(Credential { id, integration, label, secret: secret.ok()? })
    };
    let mut all: Vec<_> = rows.into_iter().filter_map(fits).collect();
    // Older versions had several for one, the one in use first.
    let mut seen = HashSet::new();
    all.retain(|one| seen.insert(one.integration.clone()));
    Ok(all)
}

fn updated(write: &mut Write, integration: &str, id: &str) {
    write.announce(Event::new("credential.updated", json!({"integrationID": integration, "credentialID": id})));
}

fn switched(write: &mut Write, integration: &str, id: Option<&str>) {
    write.announce(Event::new("credential.switched", json!({"integrationID": integration, "credentialID": id})));
    // Which providers and models there are depends on the accounts.
    for kind in ["provider.updated", "model.updated"] {
        write.announce(Event::new(kind, json!({})));
    }
}
