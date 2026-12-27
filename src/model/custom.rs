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

/// What the address says about one of its models. Only the ID is certain.
#[derive(Debug, Deserialize)]
struct Listed {
    id: String,
    #[serde(alias = "display_name", alias = "displayName")]
    name: Option<Value>,
    #[serde(alias = "context_window", alias = "max_model_len", alias = "max_input_tokens", alias = "inputTokenLimit")]
    context_length: Option<Value>,
}

/// Google calls the ID a name, and also lists models that do not write text.
fn like_the_others(mut model: Value) -> Option<Value> {
    let writes =
        model["supportedGenerationMethods"].as_array().is_none_or(|ways| ways.contains(&json!("generateContent")));
    let id = model["name"].as_str()?.trim_start_matches("models/").to_owned();
    let fields = model.as_object_mut().filter(|_| writes)?;
    fields.remove("name");
    fields.insert("id".to_owned(), id.into());
    Some(model)
}

impl Listed {
    fn settings(&self) -> Value {
        let mut model = json!({});
        if let Some(name) = self.name.as_ref().and_then(Value::as_str).filter(|name| !name.is_empty()) {
            model["name"] = name.into();
        }
        if let Some(size) = self.context_length.as_ref().and_then(Value::as_u64).filter(|size| *size > 0) {
            model["limit"] = json!({"context": size});
        }
        model
    }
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
        let models: IndexMap<&str, Value> = match (&listed, named.is_empty()) {
            (Ok(listed), true) => listed.iter().map(|model| (model.id.as_str(), model.settings())).collect(),
            (Err(problem), true) => {
                let message = format!("{problem} Enter the IDs of its models.");
                return Err(Error::Field { message, field: "models" });
            }
            (listed, false) => {
                let known = |id: &str| listed.as_ref().ok()?.iter().find(|model| model.id == id);
                named.into_iter().map(|id| (id, known(id).map_or_else(|| json!({}), Listed::settings))).collect()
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
    ) -> Result<std::result::Result<Vec<Listed>, String>> {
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
        let listed = async {
            let mut body: Value = answer.json().await?;
            let models = match self.api {
                Api::GenerateContent => serde_json::from_value::<Vec<Value>>(body["models"].take())?
                    .into_iter()
                    .filter_map(like_the_others)
                    .collect(),
                _ => serde_json::from_value::<Vec<Value>>(body["data"].take())?,
            };
            anyhow::Ok(models.iter().filter_map(|model| Listed::deserialize(model).ok()).collect::<Vec<_>>())
        };
        let listed = listed.await.unwrap_or_default();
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
}
