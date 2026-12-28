//! The accounts themselves: keys and tokens. Keys of the user's Thinkite account come from `sharing/`, and hide those that
//! were entered here.

use std::sync::{Arc, RwLock};

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use crate::db::{Database, Write};
use crate::error::{Error, Result};
use crate::event::Event;
use crate::id;
use crate::sharing::{ApiKey, Secrets, Sharing};
use crate::{model, websearch};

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

/// Whether all devices use the same key for it. For providers that were added by their address they do not, because
/// another device may know another address by the same name, and must not get to see the key.
fn is_shared(integration: &str, secret: &Secret) -> bool {
    let is_offered = model::is_offered(integration) || websearch::is_offered(integration);
    is_offered && matches!(secret, Secret::Key { .. })
}

/// The accounts in the database. A copy stays in memory, because every question about models needs them.
pub struct Store {
    db: Database,
    known: Arc<RwLock<Arc<Vec<Credential>>>>,
    sharing: Arc<Sharing>,
}

impl Store {
    pub async fn open(db: Database, sharing: Arc<Sharing>) -> Result<Self> {
        let known = Arc::new(RwLock::new(Arc::new(db.read(all).await?)));
        let own = known.clone();
        sharing.on_own_keys(move || {
            let known = own.read().unwrap().clone();
            let keys = known.iter().filter(|one| is_shared(&one.integration, &one.secret));
            keys.filter_map(|one| match &one.secret {
                Secret::Key { key } => Some(ApiKey {
                    // Not the same, or removing it there could remove it here as well.
                    id: id::ascending("cred"),
                    integration: one.integration.clone(),
                    label: one.label.clone(),
                    key: key.clone(),
                }),
                Secret::OAuth { .. } => None,
            })
            .collect()
        });
        Ok(Self { db, known, sharing })
    }

    /// The accounts, the one in use first and then the newest.
    pub fn all(&self) -> Arc<Vec<Credential>> {
        let own = self.known.read().unwrap().clone();
        let Some(shared) = self.sharing.keys() else { return own };
        let shared = shared.into_iter().map(|ApiKey { id, integration, label, key }| Credential {
            id,
            integration,
            label,
            secret: Secret::Key { key },
        });
        let own = own.iter().filter(|one| !is_shared(&one.integration, &one.secret)).cloned();
        Arc::new(shared.chain(own).collect())
    }

    fn has_shared(&self, id: &str) -> bool {
        self.sharing.keys().is_some_and(|keys| keys.iter().any(|key| key.id == id))
    }

    /// Changes the keys of the account.
    async fn edit(&self, change: impl Fn(&mut Secrets) + Send + Sync) -> Result<()> {
        self.sharing.edit(change).await.map_err(|error| match error {
            // Clients show the message of a refusal, but not of a 503.
            Error::Unavailable { message, .. } => Error::Invalid { message, kind: Some("unreachable"), field: None },
            other => other,
        })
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
        if let Secret::Key { key } = &secret
            && is_shared(&integration, &secret)
            && self.sharing.keys().is_some()
        {
            let label = label.unwrap_or_else(|| free_label(&self.all(), &integration, &name));
            let id = id::ascending("cred");
            let key = ApiKey { id: id.clone(), integration, label, key: key.clone() };
            self.edit(|secrets| secrets.add(key.clone())).await?;
            return Ok(id);
        }
        self.change(move |write| {
            let taken = all(write)?;
            let label = label.unwrap_or_else(|| free_label(&taken, &integration, &name));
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
        if self.has_shared(&id) {
            return self.edit(|secrets| secrets.use_key(&id)).await;
        }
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
        if self.has_shared(&id) {
            return self.edit(|secrets| secrets.rename(&id, &label)).await;
        }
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
        if self.has_shared(&id) {
            return self.edit(|secrets| secrets.remove(&id)).await;
        }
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

/// The name of the integration, with a number if there is one already.
fn free_label(taken: &[Credential], integration: &str, name: &str) -> String {
    let is_taken = |label: &String| taken.iter().any(|one| one.integration == integration && one.label == *label);
    let numbered = (2..).map(|number| format!("{name} {number}"));
    [name.to_owned()].into_iter().chain(numbered).find(|label| !is_taken(label)).unwrap_or_default()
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
