//! Providers that the user adds by their address: a relay, a server of their own, or one that models.dev does not know.

use std::time::Duration;

use indexmap::IndexMap;
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{Error, Result};

/// What the address speaks.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Api {
    ChatCompletions,
    Responses,
    Messages,
    GenerateContent,
}

impl Api {
    fn package(self) -> &'static str {
        match self {
            Self::ChatCompletions => "@opencode/ai/providers/openai-compatible",
            Self::Responses => "@opencode/ai/providers/openai-compatible/responses",
            Self::Messages => "@opencode/ai/providers/anthropic-compatible",
            Self::GenerateContent => "@opencode/ai/providers/google",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct Custom {
    pub name: String,
    api: Api,
    url: String,
    /// Without one the stored key stays. A server of one's own may not need any.
    pub key: Option<String>,
    /// Without any, all that the address lists.
    #[serde(default)]
    models: Vec<String>,
}

/// Some addresses say what a model is for. These are not for talking.
const OTHER_KINDS: [&str; 11] = [
    "decision",
    "embedding",
    "embeddings",
    "evaluation",
    "extraction",
    "image",
    "realtime",
    "reranking",
    "speech",
    "transcription",
    "video",
];

/// A model that the address lists, and its settings here. Only the ID is certain, and everybody has other names for the
/// rest. Nothing if one cannot talk to it.
fn listed(model: &Value) -> Option<(String, Value)> {
    // Google calls the ID a name.
    let id = model["id"].as_str().or_else(|| model["name"].as_str()?.strip_prefix("models/"))?;
    let ways = model["supportedGenerationMethods"].as_array();
    let writes = ways.is_none_or(|ways| ways.contains(&json!("generateContent")));
    if !writes || model["type"].as_str().is_some_and(|kind| OTHER_KINDS.contains(&kind)) {
        return None;
    }
    let mut settings = json!({});
    let mut names = ["name", "display_name", "displayName"].iter().filter_map(|key| model[key].as_str());
    if let Some(name) = names.find(|name| !name.is_empty() && !name.starts_with("models/")) {
        settings["name"] = name.into();
    }
    let sizes = ["context_length", "context_window", "max_model_len", "max_input_tokens", "inputTokenLimit"];
    let mut sizes = sizes.iter().map(|key| &model[key]).chain([&model["limit"]["context"]]).filter_map(Value::as_u64);
    if let Some(size) = sizes.find(|size| *size > 0) {
        settings["limit"] = json!({"context": size});
    }
    Some((id.to_owned(), settings))
}

impl Custom {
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

    /// The settings for it. Asks the address, so that a wrong one or a wrong key is noticed at once.
    pub async fn settings(&self, client: &reqwest::Client, key: Option<&str>) -> Result<Value> {
        let base = self.base()?;
        let listed = self.list(client, &base, key).await?;
        let named: Vec<_> = self.models.iter().map(|id| id.trim()).filter(|id| !id.is_empty()).collect();
        let models: IndexMap<String, Value> = match (listed, named.is_empty()) {
            (Ok(listed), true) => listed,
            (Err(problem), true) => {
                let message = format!("{problem} Enter the IDs of its models.");
                return Err(Error::Field { message, field: "models" });
            }
            (listed, false) => {
                let mut known = listed.unwrap_or_default();
                let mut settings = |id: &str| known.swap_remove(id).unwrap_or_else(|| json!({}));
                named.into_iter().map(|id| (id.to_owned(), settings(id))).collect()
            }
        };
        Ok(json!({
            "name": self.name.trim(),
            "package": self.api.package(),
            "settings": {"baseURL": base},
            "models": models,
        }))
    }

    /// The models at the address. Not all addresses have a list, which is the inner error.
    async fn list(
        &self,
        client: &reqwest::Client,
        base: &str,
        key: Option<&str>,
    ) -> Result<std::result::Result<IndexMap<String, Value>, String>> {
        let place = format!("{base}/models");
        let request = match self.api {
            Api::Messages => client.get(format!("{place}?limit=1000")).header("anthropic-version", "2023-06-01"),
            Api::GenerateContent => client.get(format!("{place}?pageSize=1000")),
            Api::ChatCompletions | Api::Responses => client.get(&place),
        };
        let request = match (self.api, key) {
            (_, None) => request,
            (Api::Messages, Some(key)) => request.header("x-api-key", key),
            (Api::GenerateContent, Some(key)) => request.header("x-goog-api-key", key),
            (Api::ChatCompletions | Api::Responses, Some(key)) => request.bearer_auth(key),
        };
        let request = request.timeout(Duration::from_secs(15));
        let answer = request.send().await.map_err(|_| Error::Refused(format!("Cannot reach {place}.")))?;
        match answer.status() {
            StatusCode::UNAUTHORIZED if key.is_none() => {
                return Err(Error::Refused("This address needs an API key.".to_owned()));
            }
            StatusCode::UNAUTHORIZED => {
                return Err(Error::Refused("This address does not accept the API key.".to_owned()));
            }
            status if !status.is_success() => return Ok(Err(format!("{place} answered with {}.", status.as_u16()))),
            _ => {}
        }
        let body: Value = answer.json().await.unwrap_or_default();
        let models = if matches!(self.api, Api::GenerateContent) { &body["models"] } else { &body["data"] };
        let listed: IndexMap<_, _> = models.as_array().into_iter().flatten().filter_map(listed).collect();
        Ok(if listed.is_empty() { Err(format!("{place} lists no models.")) } else { Ok(listed) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base(api: &str, url: &str) -> Option<String> {
        let custom: Custom = serde_json::from_value(json!({"name": "x", "api": api, "url": url})).unwrap();
        custom.base().ok()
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

    #[test]
    fn reads_what_different_addresses_say_about_a_model() {
        for (model, expected) in [
            (json!({"id": "a"}), Some(("a", json!({})))),
            (
                json!({"id": "a/b", "name": "B", "display_name": "Bee", "context_length": 9, "context_window": 8}),
                Some(("a/b", json!({"name": "B", "limit": {"context": 9}}))),
            ),
            (
                json!({"id": "go", "type": "chat", "limit": {"context": 7}}),
                Some(("go", json!({"limit": {"context": 7}}))),
            ),
            (json!({"id": "claude", "type": "model", "context_window": 0}), Some(("claude", json!({})))),
            (
                json!({"name": "models/gemini", "displayName": "Gemini", "inputTokenLimit": 6}),
                Some(("gemini", json!({"name": "Gemini", "limit": {"context": 6}}))),
            ),
            (json!({"name": "models/numbers", "supportedGenerationMethods": ["embedContent"]}), None),
            (json!({"id": "numbers", "type": "embedding"}), None),
            (json!({"nothing": 1}), None),
        ] {
            let expected = expected.map(|(id, settings)| (id.to_owned(), settings));
            assert_eq!(listed(&model), expected, "{model}");
        }
    }
}
