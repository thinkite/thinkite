//! Accounts of model providers and tool servers, and how they are connected.

pub mod method;
pub mod store;

use std::env;
use std::sync::Arc;

use serde::Serialize;
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;

use crate::error::{Error, Result};
use crate::form::Answer;
use crate::sort;
use method::Method;
use store::{Credential, Secret, Store};

/// Something one can have an account for.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Integration {
    pub id: String,
    pub name: String,
    pub metadata: Option<Map<String, Value>>,
    pub methods: Vec<Method>,
}

/// An account that is there.
#[derive(Debug, Clone, PartialEq)]
pub enum Connection {
    Account(Credential),
    /// The variable that holds a key.
    Env(String),
}

impl Connection {
    fn shown(&self) -> Value {
        match self {
            Self::Account(Credential { id, label, secret, .. }) => {
                json!({"type": "credential", "id": id, "label": label, "method": secret.kind()})
            }
            Self::Env(name) => json!({"type": "env", "name": name}),
        }
    }

    pub fn secret(&self) -> Option<Secret> {
        match self {
            Self::Account(credential) => Some(credential.secret.clone()),
            Self::Env(name) => Some(Secret::Key { key: env::var(name).ok()?, metadata: None }),
        }
    }
}

impl Integration {
    /// Its accounts, the one in use first.
    pub fn connections(&self, known: &[Credential]) -> Vec<Connection> {
        let own = known.iter().filter(|credential| credential.integration == self.id);
        let names = self.methods.iter().filter_map(|method| match method {
            Method::Env { names } => Some(names),
            _ => None,
        });
        let set = names.flatten().filter(|name| env::var_os(name).is_some_and(|value| !value.is_empty()));
        own.cloned().map(Connection::Account).chain(set.cloned().map(Connection::Env)).collect()
    }

    pub fn shown(&self, known: &[Credential]) -> Value {
        let mut shown = json!(self);
        shown["connections"] = self.connections(known).iter().map(Connection::shown).collect();
        shown
    }

    pub async fn connect_key(&self, store: &Store, key: String, answer: Answer, label: Option<String>) -> Result<()> {
        let form = self.methods.iter().find_map(|method| match method {
            Method::Key { form, .. } => Some(form.as_deref()),
            _ => None,
        });
        let form = form.ok_or_else(|| anyhow::anyhow!("{} takes no key", self.id))?;
        let metadata = check(form, answer, "Key")?;
        store.create(&self.id, &self.name, label, Secret::Key { key, metadata }).await?;
        Ok(())
    }

    /// Forgets all accounts for it, except the one to keep.
    pub async fn forget(store: &Store, integration: &str, keep: Option<&str>) -> Result<()> {
        for one in store.all().iter().filter(|one| one.integration == integration && Some(one.id.as_str()) != keep) {
            store.remove(one.id.clone()).await?;
        }
        Ok(())
    }

    pub async fn connect_external(
        &self,
        store: &Store,
        wanted: String,
        answer: Answer,
        label: Option<String>,
    ) -> Result<()> {
        let form = self.methods.iter().find_map(|method| match method {
            Method::External { id, form, .. } if *id == wanted => Some(form),
            _ => None,
        });
        let form = form.ok_or_else(|| Error::login(format!("External method not found: {wanted}")))?;
        let metadata = check(Some(form), answer, "External")?;
        store.create(&self.id, &self.name, label, Secret::External { method: wanted, metadata }).await?;
        Ok(())
    }
}

/// Sorts integrations the way people look for names.
pub fn in_order(mut integrations: Vec<Integration>) -> Vec<Integration> {
    integrations.sort_by(|a, b| sort::by_name(&a.name, &b.name));
    integrations
}

fn check(form: Option<&[crate::form::Field]>, answer: Answer, what: &str) -> Result<Option<Answer>> {
    match form {
        Some(form) => crate::form::check_answer(form, &answer).map_err(Error::login)?,
        None if !answer.is_empty() => {
            return Err(Error::login(format!("{what} method does not accept a form answer")));
        }
        None => {}
    }
    Ok(Some(answer).filter(|answer| !answer.is_empty()))
}

pub type Accounts = Arc<Vec<Credential>>;
