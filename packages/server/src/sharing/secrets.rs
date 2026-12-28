//! What is in the box: who may open it, and the API keys.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::model::custom::{Custom, is_custom};

/// A device that was let in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub public_key: String,
    /// Where it gets letters.
    pub address: String,
    pub name: String,
    pub kind: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiKey {
    pub id: String,
    pub integration: String,
    pub label: String,
    pub key: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Secrets {
    pub members: Vec<Member>,
    /// One for each provider.
    pub keys: Vec<ApiKey>,
    /// The providers that were added by their address. As JSON, so that what a newer Thinkite writes stays as it is.
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub endpoints: Map<String, Value>,
    /// What a newer Thinkite put in.
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl Secrets {
    pub fn has(&self, device: &str) -> bool {
        self.members.iter().any(|member| member.public_key == device)
    }

    pub fn enter(&mut self, member: Member) {
        self.leave(&member.public_key);
        self.members.push(member);
    }

    pub fn leave(&mut self, device: &str) {
        self.members.retain(|member| member.public_key != device);
    }

    /// Puts a key in the place of the one that the provider had.
    pub fn add(&mut self, key: ApiKey) {
        self.keys.retain(|one| one.integration != key.integration);
        self.keys.push(key);
    }

    pub fn remove(&mut self, id: &str) {
        self.keys.retain(|key| key.id != id);
    }

    pub fn remove_endpoint(&mut self, id: &str) {
        self.endpoints.remove(id);
        self.keys.retain(|key| key.integration != id);
    }

    fn key(&self, provider: &str) -> Option<&str> {
        self.keys.iter().find(|key| key.integration == provider).map(|key| key.key.as_str())
    }

    /// Whether the account has something for this provider, which counts instead of what a computer has.
    pub fn provides(&self, provider: &str) -> bool {
        if is_custom(provider) { self.endpoints.contains_key(provider) } else { self.key(provider).is_some() }
    }
}

/// What this computer has itself.
#[derive(Clone, Default)]
pub struct Own {
    pub keys: Vec<ApiKey>,
    pub endpoints: BTreeMap<String, Custom>,
}

/// Something that this computer has and the account does not, or not the same.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub id: String,
    pub name: String,
    /// Of a provider that was added by its address.
    pub url: Option<String>,
    /// It would take the place of what the account has.
    pub is_update: bool,
    /// Whether most people want it in the account: it is new there, and other devices can reach it.
    pub is_suggested: bool,
}

impl Own {
    fn key(&self, provider: &str) -> Option<&ApiKey> {
        self.keys.iter().find(|key| key.integration == provider)
    }

    pub fn ids(&self) -> impl Iterator<Item = &str> {
        let keys = self.keys.iter().map(|key| key.integration.as_str());
        keys.filter(|id| !is_custom(id)).chain(self.endpoints.keys().map(String::as_str))
    }

    pub fn offers(&self, account: &Secrets) -> Vec<Offer> {
        let offer = |id: &str| {
            let endpoint = self.endpoints.get(id);
            let key = self.key(id);
            let is_same = account.endpoints.get(id) == endpoint.map(|endpoint| json!(endpoint)).as_ref()
                && account.key(id) == key.map(|key| key.key.as_str());
            let is_update = account.provides(id);
            (!is_same).then(|| Offer {
                id: id.to_owned(),
                name: endpoint.map(|one| &one.name).or(key.map(|key| &key.label)).cloned().unwrap_or_default(),
                url: endpoint.map(|endpoint| endpoint.url.clone()),
                is_update,
                is_suggested: !is_update && !endpoint.is_some_and(Custom::is_here),
            })
        };
        self.ids().filter_map(offer).collect()
    }

    /// Puts what this computer has for a provider into the account.
    pub fn put(&self, provider: &str, account: &mut Secrets) {
        if let Some(endpoint) = self.endpoints.get(provider) {
            // Its old key was for another address.
            account.remove_endpoint(provider);
            account.endpoints.insert(provider.to_owned(), json!(endpoint));
        }
        if let Some(key) = self.key(provider) {
            account.add(key.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(provider: &str, key: &str) -> ApiKey {
        ApiKey {
            id: format!("{provider} {key}"),
            integration: provider.into(),
            label: provider.into(),
            key: key.into(),
        }
    }

    fn endpoint(url: &str) -> Custom {
        serde_json::from_value(json!({"name": "Mine", "api": "messages", "url": url})).unwrap()
    }

    #[test]
    fn there_is_one_key_for_each_provider() {
        let mut account = Secrets::default();
        for new in [key("openai", "1"), key("google", "2"), key("openai", "3")] {
            account.add(new);
        }
        assert_eq!((account.keys.len(), account.key("openai")), (2, Some("3")));
        account.remove("openai 1");
        assert!(account.provides("openai"));
        account.remove("openai 3");
        assert!(!account.provides("openai"));
    }

    #[test]
    fn offers_what_the_account_lacks_or_has_differently() {
        let own = Own {
            keys: vec![
                key("openai", "1"),
                key("google", "2"),
                key("deepseek", "3"),
                key("custom-a", "4"),
                key("custom-gone", "5"),
            ],
            endpoints: [("custom-a", "https://a.b"), ("custom-here", "http://localhost:1")]
                .map(|(id, url)| (id.to_owned(), endpoint(url)))
                .into(),
        };
        let mut account = Secrets { keys: vec![key("google", "2"), key("deepseek", "other")], ..Secrets::default() };
        let offers = |account: &Secrets| {
            let offers = own.offers(account).into_iter();
            offers.map(|one| (one.id, one.is_update, one.is_suggested)).collect::<Vec<_>>()
        };
        assert_eq!(
            offers(&account),
            [
                ("openai".to_owned(), false, true),
                ("deepseek".to_owned(), true, false),
                ("custom-a".to_owned(), false, true),
                ("custom-here".to_owned(), false, false)
            ]
        );
        for id in ["openai", "deepseek", "custom-a", "custom-here"] {
            own.put(id, &mut account);
        }
        assert_eq!(offers(&account), []);
        assert_eq!(account.key("custom-a"), Some("4"));
    }

    #[test]
    fn a_key_is_never_used_for_another_address() {
        let mut account = Secrets { keys: vec![key("custom-a", "old")], ..Secrets::default() };
        account.endpoints.insert("custom-a".into(), json!(endpoint("https://old")));
        let own = Own { endpoints: [("custom-a".to_owned(), endpoint("https://new"))].into(), ..Own::default() };
        own.put("custom-a", &mut account);
        assert_eq!(account.key("custom-a"), None);
    }

    #[test]
    fn what_a_newer_version_adds_stays() {
        let text = r#"{"members":[],"keys":[],"servers":[1]}"#;
        assert_eq!(serde_json::to_string(&serde_json::from_str::<Secrets>(text).unwrap()).unwrap(), text);
    }
}
