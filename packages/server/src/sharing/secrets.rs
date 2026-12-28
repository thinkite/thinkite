//! What is in the box: who may open it, and the API keys.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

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
    /// The one in use first.
    pub keys: Vec<ApiKey>,
    /// What a newer Thinkite put in.
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

/// Something that was changed here and that the others have to hear of. To make it twice does no harm.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Change {
    Enter(Member),
    /// Adds a key and uses it from now on.
    Add(ApiKey),
    Use {
        id: String,
    },
    Rename {
        id: String,
        label: String,
    },
    Remove {
        id: String,
    },
}

impl Secrets {
    pub fn has(&self, device: &str) -> bool {
        self.members.iter().any(|member| member.public_key == device)
    }

    pub fn apply(&mut self, change: Change) {
        match change {
            Change::Enter(member) => {
                self.members.retain(|known| known.public_key != member.public_key);
                self.members.push(member);
            }
            Change::Add(key) => {
                self.keys.retain(|known| known.id != key.id);
                self.keys.insert(0, key);
            }
            Change::Use { id } => {
                if let Some(at) = self.keys.iter().position(|key| key.id == id) {
                    self.keys[..=at].rotate_right(1);
                }
            }
            Change::Rename { id, label } => {
                if let Some(key) = self.keys.iter_mut().find(|key| key.id == id) {
                    key.label = label;
                }
            }
            Change::Remove { id } => self.keys.retain(|key| key.id != id),
        }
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
        for change in ["a", "b", "c"].map(|id| Change::Add(key(id))) {
            secrets.apply(change);
        }
        assert_eq!(ids(&secrets), "cba");
        for (change, left) in [
            (Change::Use { id: "a".into() }, "acb"),
            (Change::Remove { id: "c".into() }, "ab"),
            (Change::Rename { id: "b".into(), label: "work".into() }, "ab"),
            (Change::Use { id: "gone".into() }, "ab"),
        ] {
            for _ in 0..2 {
                secrets.apply(change.clone());
                assert_eq!(ids(&secrets), left);
            }
        }
        assert_eq!(secrets.keys[1].label, "work");
    }

    #[test]
    fn what_a_newer_version_adds_stays() {
        let text = r#"{"members":[],"keys":[],"servers":[1]}"#;
        assert_eq!(serde_json::to_string(&serde_json::from_str::<Secrets>(text).unwrap()).unwrap(), text);
    }
}
