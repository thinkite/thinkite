//! What is in the box: who may open it, and the API keys.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A device that was let in.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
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
    /// The one in use first.
    pub keys: Vec<ApiKey>,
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

    /// Adds a key and uses it from now on.
    pub fn add(&mut self, key: ApiKey) {
        self.keys.insert(0, key);
    }

    pub fn use_key(&mut self, id: &str) {
        if let Some(at) = self.keys.iter().position(|key| key.id == id) {
            self.keys[..=at].rotate_right(1);
        }
    }

    pub fn rename(&mut self, id: &str, label: &str) {
        if let Some(key) = self.keys.iter_mut().find(|key| key.id == id) {
            label.clone_into(&mut key.label);
        }
    }

    pub fn remove(&mut self, id: &str) {
        self.keys.retain(|key| key.id != id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes() {
        let key = |id: &str| ApiKey { id: id.into(), integration: "openai".into(), label: id.into(), key: "x".into() };
        let mut secrets = Secrets::default();
        let ids = |secrets: &Secrets| secrets.keys.iter().map(|key| key.id.clone()).collect::<Vec<_>>().concat();
        for id in ["a", "b", "c"] {
            secrets.add(key(id));
        }
        assert_eq!(ids(&secrets), "cba");
        secrets.use_key("a");
        assert_eq!(ids(&secrets), "acb");
        secrets.remove("c");
        secrets.rename("b", "work");
        secrets.use_key("gone");
        assert_eq!(ids(&secrets), "ab");
        assert_eq!(secrets.keys[1].label, "work");
    }

    #[test]
    fn what_a_newer_version_adds_stays() {
        let text = r#"{"members":[],"keys":[],"servers":[1]}"#;
        assert_eq!(serde_json::to_string(&serde_json::from_str::<Secrets>(text).unwrap()).unwrap(), text);
    }
}
