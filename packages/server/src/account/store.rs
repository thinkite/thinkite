//! The accounts themselves: one key or token for each provider and tool server. Keys of the user's Thinkite account come
//! from `sharing/`, and hide those that were entered here.

use std::collections::HashSet;
use std::sync::{Arc, RwLock};

use rusqlite::{Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use crate::db::{Database, Write};
use crate::error::{Error, Result};
use crate::event::Event;
use crate::id;
use crate::model::custom::{Custom, is_custom};
use crate::sharing::{ApiKey, Own, Secrets, Sharing};
use crate::{model, websearch};

#[derive(Debug, Clone, PartialEq)]
pub struct Credential {
    pub id: String,
    pub integration: String,
    pub label: String,
    pub secret: Secret,
    /// All devices of the user's Thinkite account have it.
    pub is_shared: bool,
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

/// Whether the user's Thinkite account can have it: keys of model and search providers. Tool servers and providers from
/// settings files that the user wrote are different on each computer.
fn can_be_shared(integration: &str, secret: &Secret) -> bool {
    let is_known = model::is_offered(integration) || websearch::is_offered(integration) || is_custom(integration);
    is_known && matches!(secret, Secret::Key { .. })
}

/// The accounts in the database. A copy stays in memory, because every question about models needs them.
pub struct Store {
    db: Database,
    known: Arc<RwLock<Arc<Vec<Credential>>>>,
    pub sharing: Arc<Sharing>,
}

impl Store {
    pub async fn open(db: Database, sharing: Arc<Sharing>) -> Result<Self> {
        let known = Arc::new(RwLock::new(Arc::new(db.read(all).await?)));
        Ok(Self { db, known, sharing })
    }

    /// The keys of this computer that could be in the user's Thinkite account.
    pub fn own_keys(&self) -> Vec<ApiKey> {
        let known = self.known.read().unwrap().clone();
        let keys = known.iter().filter(|one| can_be_shared(&one.integration, &one.secret));
        keys.filter_map(|one| match &one.secret {
            Secret::Key { key } => Some(ApiKey {
                id: one.id.clone(),
                integration: one.integration.clone(),
                label: one.label.clone(),
                key: key.clone(),
            }),
            Secret::OAuth { .. } => None,
        })
        .collect()
    }

    pub fn all(&self) -> Arc<Vec<Credential>> {
        let own = self.known.read().unwrap().clone();
        let Some(shared) = self.sharing.keys() else { return own };
        let shared = shared.into_iter().map(|ApiKey { id, integration, label, key }| Credential {
            id,
            integration,
            label,
            secret: Secret::Key { key },
            is_shared: true,
        });
        let counts = |one: &&Credential| {
            !can_be_shared(&one.integration, &one.secret) || !self.sharing.provides(&one.integration)
        };
        Arc::new(shared.chain(own.iter().filter(counts).cloned()).collect())
    }

    fn has_shared(&self, id: &str) -> bool {
        self.sharing.keys().is_some_and(|keys| keys.iter().any(|key| key.id == id))
    }

    /// Whether a new key for it goes into the user's Thinkite account. One stays where it is when it changes.
    fn shares(&self, integration: &str) -> bool {
        let is_new = || !self.known.read().unwrap().iter().any(|one| one.integration == integration);
        // One for an address belongs where the address is.
        self.sharing.provides(integration) || self.sharing.keys().is_some() && !is_custom(integration) && is_new()
    }

    /// Adds a provider by its address to the user's Thinkite account, or changes it. Without a key the old one stays.
    pub async fn share_endpoint(&self, id: &str, endpoint: &Custom, key: Option<&str>) -> Result<()> {
        let key = key.map(|key| ApiKey {
            id: id::ascending("cred"),
            integration: id.to_owned(),
            label: endpoint.name.clone(),
            key: key.to_owned(),
        });
        self.edit(|account| {
            account.endpoints.insert(id.to_owned(), json!(endpoint));
            key.iter().for_each(|key| account.add(key.clone()));
        })
        .await
    }

    /// Moves providers of this computer into the user's Thinkite account.
    pub async fn share(&self, own: &Own, chosen: &[String]) -> Result<()> {
        self.edit(|account| chosen.iter().for_each(|provider| own.put(provider, account))).await?;
        // Not before the account has them, or they could get lost.
        let known = self.known.read().unwrap().clone();
        for one in known.iter().filter(|one| chosen.contains(&one.integration)) {
            self.forget(one.clone()).await?;
        }
        Ok(())
    }

    pub async fn remove_shared_endpoint(&self, id: &str) -> Result<()> {
        self.edit(|account| account.remove_endpoint(id)).await
    }

    /// Changes the keys of the account.
    async fn edit(&self, change: impl Fn(&mut Secrets) + Send + Sync) -> Result<()> {
        self.sharing.edit(change).await.map_err(readable)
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
        if let Secret::Key { key } = &secret
            && can_be_shared(&integration, &secret)
            && self.shares(&integration)
        {
            let key = ApiKey { id, integration, label, key: key.clone() };
            return self.edit(|secrets| secrets.add(key.clone())).await;
        }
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
        if self.has_shared(&id) {
            return self.edit(|secrets| secrets.remove(&id)).await;
        }
        let own = self.known.read().unwrap().iter().find(|one| one.id == id).cloned();
        match own {
            Some(own) => self.forget(own).await,
            None => Ok(()),
        }
    }

    async fn forget(&self, Credential { id, integration, .. }: Credential) -> Result<()> {
        self.change(move |write| {
            write.execute("DELETE FROM credential WHERE integration_id = ?1", [&integration])?;
            updated(write, &integration, &id);
            switched(write, &integration, None);
            Ok(())
        })
        .await
    }
}

/// Clients show the message of a refusal, but not of a 503.
fn readable(error: Error) -> Error {
    match error {
        Error::Unavailable { message, .. } => Error::Invalid { message, kind: Some("unreachable"), field: None },
        other => other,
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
        Some(Credential { id, integration, label, secret: secret.ok()?, is_shared: false })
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
