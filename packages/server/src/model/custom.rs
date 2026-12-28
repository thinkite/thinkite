//! Providers that the user adds by their address: a relay, a server of their own, or one that models.dev does not know.

use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Host;

use super::lists::{Api, Place, Problem};
use crate::error::{Error, Result};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "object")]
pub struct Custom {
    pub name: String,
    api: Api,
    pub url: String,
    /// Without one the stored key stays. A server of one's own may not need any.
    #[serde(skip_serializing)]
    pub key: Option<String>,
    /// Without any, all that the address lists.
    #[serde(default)]
    models: Vec<String>,
}

/// The IDs of these begin with this.
const MARK: &str = "custom-";

pub fn is_custom(provider: &str) -> bool {
    provider.starts_with(MARK)
}

impl Custom {
    /// Whether it is on this computer, where no other device finds it.
    pub fn is_here(&self) -> bool {
        let Ok(url) = Url::parse(self.url.trim()) else { return false };
        match url.host() {
            Some(Host::Domain(name)) => name == "localhost" || name.ends_with(".localhost"),
            Some(Host::Ipv4(address)) => address.is_loopback() || address.is_unspecified(),
            Some(Host::Ipv6(address)) => address.is_loopback() || address.is_unspecified(),
            None => false,
        }
    }

    /// Where its API begins. People also paste the address of a single call.
    fn base(&self) -> Result<String> {
        let refused = || Error::Refused("Enter an address that starts with http:// or https://.".to_owned());
        let url = Url::parse(self.url.trim()).map_err(|_| refused())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(refused());
        }
        let mut base = url.as_str().trim_end_matches('/');
        for call in ["/chat/completions", "/responses", "/messages"] {
            base = base.strip_suffix(call).unwrap_or(base);
        }
        // Whoever speaks like Anthropic is often listed without the version.
        let add = if matches!(self.api, Api::Messages) && !base.ends_with("/v1") { "/v1" } else { "" };
        Ok(format!("{base}{add}"))
    }

    /// Reads the settings that `settings` made.
    pub fn read(settings: &Value) -> Option<Self> {
        Some(Self {
            name: settings["name"].as_str()?.to_owned(),
            api: Api::of(settings["package"].as_str()?),
            url: settings["settings"]["baseURL"].as_str()?.to_owned(),
            key: None,
            models: settings["models"].as_object().into_iter().flat_map(Map::keys).cloned().collect(),
        })
    }

    /// The settings for it. Asks the address, so that a wrong one or a wrong key is noticed at once.
    pub async fn settings(&self, client: &reqwest::Client, key: Option<&str>) -> Result<Value> {
        let base = self.base()?;
        let url = self.api.list(&base);
        let key = key.map(str::to_owned);
        let place = Place { provider: self.name.clone(), url, api: self.api, key, headers: Default::default() };
        let listed = place.read(client, Duration::from_secs(15)).await;
        let is_named = self.named().next().is_some();
        let url = format!("{base}/models");
        let problem = match listed {
            Err(Problem::Unreachable) => return Err(Error::Refused(format!("Cannot reach {url}."))),
            Err(Problem::Refused) if place.key.is_none() => {
                return Err(Error::Refused("This address needs an API key.".to_owned()));
            }
            Err(Problem::Refused) => {
                return Err(Error::Refused("This address does not accept the API key.".to_owned()));
            }
            Err(Problem::Status(status)) => format!("{url} answered with {}.", status.as_u16()),
            Err(Problem::Empty) => format!("{url} lists no models."),
            Ok(_) => String::new(),
        };
        if !problem.is_empty() && !is_named {
            let message = format!("{problem} Enter the IDs of its models.");
            return Err(Error::Field { message, field: "models" });
        }
        self.stored()
    }

    fn named(&self) -> impl Iterator<Item = &str> {
        self.models.iter().map(|id| id.trim()).filter(|id| !id.is_empty())
    }

    /// The settings for it, without asking.
    pub fn stored(&self) -> Result<Value> {
        let named: Map<_, _> = self.named().map(bare).collect();
        let mut settings =
            json!({"name": self.name.trim(), "package": self.api.package(), "settings": {"baseURL": self.base()?}});
        if named.is_empty() {
            settings["discovery"] = json!({"format": "openai"});
        } else {
            settings["models"] = named.into();
        }
        Ok(settings)
    }
}

/// A model that is only named. The rest is looked up.
fn bare(id: &str) -> (String, Value) {
    (id.to_owned(), json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base(api: &str, url: &str) -> Option<String> {
        let custom: Custom = serde_json::from_value(json!({"name": "x", "api": api, "url": url})).unwrap();
        custom.base().ok()
    }

    #[test]
    fn knows_what_is_on_this_computer() {
        let custom = |url: &str| Custom {
            url: url.into(),
            ..serde_json::from_value(json!({"name": "x", "api": "messages", "url": ""})).unwrap()
        };
        for url in [
            "http://localhost:11434/v1",
            "http://127.0.0.1",
            "http://[::1]:1/v1",
            "http://a.localhost",
            "http://0.0.0.0:8",
        ] {
            assert!(custom(url).is_here(), "{url}");
        }
        for url in ["https://a.b", "http://192.168.1.2:11434", "http://localhost.example.com", ""] {
            assert!(!custom(url).is_here(), "{url}");
        }
    }

    #[test]
    fn finds_where_the_api_begins() {
        for (api, url, expected) in [
            ("chat-completions", " https://a.b/v1/ ", "https://a.b/v1"),
            ("chat-completions", "https://a.b", "https://a.b"),
            ("chat-completions", "http://localhost:1/v1/chat/completions", "http://localhost:1/v1"),
            ("responses", "https://a.b/v1/responses", "https://a.b/v1"),
            ("messages", "https://a.b/anthropic", "https://a.b/anthropic/v1"),
            ("messages", "https://a.b/v1/messages", "https://a.b/v1"),
        ] {
            assert_eq!(base(api, url).as_deref(), Some(expected), "{url}");
        }
        for url in ["", "a.b/v1", "file:///etc"] {
            assert_eq!(base("messages", url), None, "{url}");
        }
    }
}
