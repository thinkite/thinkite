//! The accounts themselves: keys, tokens, and references to logins that are kept elsewhere.

use std::sync::{Arc, RwLock};

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use crate::db::{Database, Write};
use crate::error::Result;
use crate::event::Event;
use crate::id;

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
        metadata: Option<Map<String, Value>>,
    },
    /// The secret itself is elsewhere, for instance in the files of the AWS tools.
    External {
        #[serde(rename = "methodID")]
        method: String,
        metadata: Option<Map<String, Value>>,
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
            Self::External { .. } => "external",
            Self::OAuth { .. } => "oauth",
        }
    }

    /// What the user filled in besides the secret.
    pub fn answer(&self, field: &str) -> Option<&str> {
        let (Self::Key { metadata, .. } | Self::External { metadata, .. } | Self::OAuth { metadata, .. }) = self;
        metadata.as_ref()?.get(field)?.as_str().filter(|answer| !answer.is_empty())
    }
}

/// The accounts in the database. A copy stays in memory, because every question about models needs them.
pub struct Store {
    db: Database,
    known: RwLock<Arc<Vec<Credential>>>,
}

impl Store {
    pub async fn open(db: Database) -> Result<Self> {
        let known = RwLock::new(Arc::new(db.read(all).await?));
        Ok(Self { db, known })
    }

    /// The accounts, the one in use first and then the newest.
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

    /// Adds an account and uses it from now on. Without a label it is called like the integration.
    pub async fn create(&self, integration: &str, name: &str, label: Option<String>, secret: Secret) -> Result<String> {
        let (integration, name) = (integration.to_owned(), name.to_owned());
        self.change(move |write| {
            let taken = all(write)?;
            let is_taken =
                |label: &String| taken.iter().any(|one| one.integration == integration && one.label == *label);
            let label = label.unwrap_or_else(|| {
                let numbered = (2..).map(|number| format!("{name} {number}"));
                [name.clone()].into_iter().chain(numbered).find(|label| !is_taken(label)).unwrap_or_default()
            });
            let (id, now) = (id::ascending("cred"), id::now());
            write.execute("UPDATE credential SET active = 0 WHERE integration_id = ?1", [&integration])?;
            write.execute(
                "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)",
                params![id, integration, label, serde_json::to_value(&secret)?, now],
            )?;
            updated(write, &integration, &id);
            switched(write, &integration, Some(&id));
            Ok(id)
        })
        .await
    }

    pub async fn activate(&self, id: String) -> Result<()> {
        self.change(move |write| {
            let Some(integration) = integration(write, &id)? else { return Ok(()) };
            if active(write, &integration)?.as_ref() == Some(&id) {
                return Ok(());
            }
            let query = "UPDATE credential SET active = (id = ?1), time_updated = ?2 WHERE integration_id = ?3";
            write.execute(query, params![id, id::now(), integration])?;
            switched(write, &integration, Some(&id));
            Ok(())
        })
        .await
    }

    pub async fn rename(&self, id: String, label: String) -> Result<()> {
        self.change(move |write| {
            let Some(integration) = integration(write, &id)? else { return Ok(()) };
            let query = "UPDATE credential SET label = ?1, time_updated = ?2 WHERE id = ?3 AND label <> ?1";
            if write.execute(query, params![label, id::now(), id])? > 0 {
                updated(write, &integration, &id);
            }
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
        self.change(move |write| {
            let Some(integration) = integration(write, &id)? else { return Ok(()) };
            let was_active = active(write, &integration)?.as_ref() == Some(&id);
            write.execute("DELETE FROM credential WHERE id = ?1", [&id])?;
            updated(write, &integration, &id);
            if was_active {
                let next = active(write, &integration)?;
                write
                    .execute("UPDATE credential SET active = 1 WHERE id = ?1", [next.as_deref().unwrap_or_default()])?;
                switched(write, &integration, next.as_deref());
            }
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
    Ok(rows.into_iter().filter_map(fits).collect())
}

fn integration(db: &rusqlite::Connection, id: &str) -> Result<Option<String>> {
    let query = "SELECT integration_id FROM credential WHERE id = ?1 AND integration_id IS NOT NULL";
    Ok(db.query_row(query, [id], |row| row.get(0)).optional()?)
}

fn active(db: &rusqlite::Connection, integration: &str) -> Result<Option<String>> {
    let query = "SELECT id FROM credential WHERE integration_id = ?1
                 ORDER BY active DESC, time_created DESC, id DESC LIMIT 1";
    Ok(db.query_row(query, [integration], |row| row.get(0)).optional()?)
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
