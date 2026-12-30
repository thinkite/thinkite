//! The models that addresses list. The settings may say that a provider has those models.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use indexmap::IndexMap;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;

/// Nobody waits longer than this for a list.
const PATIENCE: Duration = Duration::from_secs(5);
/// How long a list counts, and how soon to ask again if nobody is there.
const FRESH: Duration = Duration::from_secs(10 * 60);
const AGAIN: Duration = Duration::from_secs(30);
/// A list that nobody has needed for so long is forgotten.
const UNUSED: Duration = Duration::from_secs(24 * 60 * 60);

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

/// What an address speaks.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Api {
    ChatCompletions,
    Responses,
    Messages,
    GenerateContent,
}

impl Api {
    const ALL: [Self; 4] = [Self::ChatCompletions, Self::Responses, Self::Messages, Self::GenerateContent];

    pub fn package(self) -> &'static str {
        match self {
            Self::ChatCompletions => "@opencode/ai/providers/openai-compatible",
            Self::Responses => "@opencode/ai/providers/openai-compatible/responses",
            Self::Messages => "@opencode/ai/providers/anthropic-compatible",
            Self::GenerateContent => "@opencode/ai/providers/google",
        }
    }

    /// Where the list usually is. Some only give a few models at a time.
    pub fn list(self, base: &str) -> String {
        let more = match self {
            Self::Messages => "?limit=1000",
            Self::GenerateContent => "?pageSize=1000",
            Self::ChatCompletions | Self::Responses => "",
        };
        format!("{base}/models{more}")
    }

    /// Most others have a list like the one of OpenAI.
    pub fn of(package: &str) -> Self {
        Self::ALL.into_iter().find(|api| api.package() == package).unwrap_or(Self::ChatCompletions)
    }
}

/// Where a list is, and who asks for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Place {
    pub provider: String,
    pub url: String,
    pub api: Api,
    pub key: Option<String>,
    pub headers: IndexMap<String, String>,
}

/// What a list says about a model. Only the ID is certain.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Found {
    pub id: String,
    pub name: Option<String>,
    pub context: Option<u64>,
    pub output: Option<u64>,
    /// Whether it takes images and PDFs.
    pub input: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Problem {
    Unreachable,
    /// The key is wrong, or there is none.
    Refused,
    Status(StatusCode),
    Empty,
}

impl Found {
    /// Everybody has other names for the same things. Nothing if one cannot talk to the model.
    fn read(model: &Value) -> Option<Self> {
        // Google calls the ID a name, and OpenAI a slug in the list of a plan.
        let id = model["id"].as_str().or(model["slug"].as_str());
        let id = id.or_else(|| model["name"].as_str()?.strip_prefix("models/"))?;
        let ways = model["supportedGenerationMethods"].as_array();
        let writes = ways.is_none_or(|ways| ways.contains(&json!("generateContent")));
        let is_hidden =
            model["visibility"].as_str().is_some_and(|it| it != "list") || model["supported_in_api"] == false;
        if !writes || is_hidden || model["type"].as_str().is_some_and(|kind| OTHER_KINDS.contains(&kind)) {
            return None;
        }
        let mut names = ["name", "display_name", "displayName"].iter().filter_map(|key| model[key].as_str());
        let name = names.find(|name| !name.is_empty() && !name.starts_with("models/"));
        let size = |places: &[&str]| {
            let mut sizes = places.iter().filter_map(|place| model.pointer(place)?.as_u64());
            sizes.find(|size| *size > 0)
        };
        let kinds = |place: &str| {
            let kinds = model.pointer(place)?.as_array()?;
            Some(kinds.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        };
        if kinds("/architecture/output_modalities").is_some_and(|kinds| !kinds.contains(&"text")) {
            return None;
        }
        let input =
            ["/architecture/input_modalities", "/modalities/input", "/input_modalities"].into_iter().find_map(kinds);
        let input = input.map(|kinds| {
            let image = kinds.iter().any(|kind| kind.starts_with("image")).then_some("image");
            let pdf = kinds.iter().any(|kind| ["file", "pdf", "application/pdf"].contains(kind)).then_some("pdf");
            ["text"].into_iter().chain(image).chain(pdf).map(str::to_owned).collect()
        });
        Some(Self {
            id: id.to_owned(),
            name: name.map(str::to_owned),
            context: size(&[
                "/context_length",
                "/context_window",
                "/max_model_len",
                "/max_input_tokens",
                "/inputTokenLimit",
                "/limit/context",
            ]),
            output: size(&[
                "/max_output_tokens",
                "/top_provider/max_completion_tokens",
                "/outputTokenLimit",
                "/limit/output",
            ]),
            input,
        })
    }
}

impl Place {
    pub async fn read(&self, client: &reqwest::Client, patience: Duration) -> Result<Vec<Found>, Problem> {
        let mut request = client.get(&self.url).timeout(patience);
        if self.api == Api::Messages {
            request = request.header("anthropic-version", "2023-06-01");
        }
        if let Some(key) = &self.key {
            request = match self.api {
                Api::Messages => request.header("x-api-key", key),
                Api::GenerateContent => request.header("x-goog-api-key", key),
                Api::ChatCompletions | Api::Responses => request.bearer_auth(key),
            };
        }
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        let answer = request.send().await.map_err(|_| Problem::Unreachable)?;
        match answer.status() {
            StatusCode::UNAUTHORIZED => return Err(Problem::Refused),
            status if !status.is_success() => return Err(Problem::Status(status)),
            _ => {}
        }
        let body: Value = answer.json().await.unwrap_or_default();
        let models = ["data", "models"].iter().find_map(|name| body[name].as_array());
        let found: Vec<_> = models.into_iter().flatten().filter_map(Found::read).collect();
        if found.is_empty() { Err(Problem::Empty) } else { Ok(found) }
    }
}

struct List {
    place: Place,
    found: Result<Arc<Vec<Found>>, Problem>,
    used: Instant,
}

/// The lists by provider.
pub type Listed = HashMap<String, Arc<Vec<Found>>>;

pub struct Lists {
    client: reqwest::Client,
    known: RwLock<Vec<List>>,
    asking: Mutex<()>,
}

impl Lists {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client, known: RwLock::default(), asking: Mutex::default() }
    }

    /// What these places list. Waits only for those that have not been asked before.
    pub async fn at(&self, places: Vec<Place>) -> Listed {
        if places.iter().any(|place| !self.knows(place)) {
            let _one = self.asking.lock().await;
            self.ask(places.iter().filter(|place| !self.knows(place)).cloned().collect()).await;
        }
        let mut known = self.known.write().unwrap();
        let needed = known.iter_mut().filter(|list| places.contains(&list.place));
        let used = needed.filter_map(|list| {
            list.used = Instant::now();
            Some((list.place.provider.clone(), list.found.as_ref().ok()?.clone()))
        });
        used.collect()
    }

    fn knows(&self, place: &Place) -> bool {
        self.known.read().unwrap().iter().any(|list| list.place == *place)
    }

    /// Asks these places, and tells whether something is different.
    async fn ask(&self, places: Vec<Place>) -> bool {
        let answers = join_all(places.iter().map(|place| place.read(&self.client, PATIENCE))).await;
        let mut known = self.known.write().unwrap();
        let mut is_new = false;
        for (place, found) in places.into_iter().zip(answers) {
            if let Err(problem) = &found {
                tracing::warn!(provider = place.provider, ?problem, "cannot read the models of a provider");
            }
            let found = found.map(Arc::new);
            match known.iter_mut().find(|list| list.place == place) {
                // Without an answer the last one still counts, unless the key is not accepted any more.
                Some(list) if found.is_err() && found != Err(Problem::Refused) && list.found.is_ok() => {}
                Some(list) => {
                    is_new |= list.found != found;
                    list.found = found;
                }
                None => known.push(List { place, found, used: Instant::now() }),
            }
        }
        is_new
    }

    /// Asks again after a while, and tells whether something is different.
    pub async fn renew(&self) -> bool {
        let is_soon = {
            let known = self.known.read().unwrap();
            known.is_empty() || known.iter().any(|list| list.found == Err(Problem::Unreachable))
        };
        tokio::time::sleep(if is_soon { AGAIN } else { FRESH }).await;
        let _one = self.asking.lock().await;
        let places = {
            let mut known = self.known.write().unwrap();
            // One that refuses is asked anew when somebody needs it, maybe with another key by then.
            known.retain(|list| list.used.elapsed() < UNUSED && list.found != Err(Problem::Refused));
            known.iter().map(|list| list.place.clone()).collect()
        };
        self.ask(places).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_different_addresses_say_about_a_model() {
        let found = |id: &str, name: Option<&str>, context, output, input: Option<&[&str]>| {
            let input = input.map(|kinds| kinds.iter().map(|kind| (*kind).to_owned()).collect());
            Some(Found { id: id.to_owned(), name: name.map(str::to_owned), context, output, input })
        };
        for (model, expected) in [
            (json!({"id": "a"}), found("a", None, None, None, None)),
            (
                json!({"id": "a/b", "name": "B", "context_length": 9, "top_provider": {"max_completion_tokens": 3},
                    "architecture": {"input_modalities": ["text", "image", "file"], "output_modalities": ["text"]}}),
                found("a/b", Some("B"), Some(9), Some(3), Some(&["text", "image", "pdf"])),
            ),
            (
                json!({"id": "go", "type": "chat", "limit": {"context": 7, "output": 2},
                    "modalities": {"input": ["text", "image/png"]}}),
                found("go", None, Some(7), Some(2), Some(&["text", "image"])),
            ),
            (
                json!({"id": "claude", "type": "model", "display_name": "Claude", "context_window": 0}),
                found("claude", Some("Claude"), None, None, None),
            ),
            (
                json!({"name": "models/gemini", "displayName": "Gemini", "inputTokenLimit": 6, "outputTokenLimit": 1}),
                found("gemini", Some("Gemini"), Some(6), Some(1), None),
            ),
            (json!({"name": "models/numbers", "supportedGenerationMethods": ["embedContent"]}), None),
            (json!({"id": "numbers", "type": "embedding"}), None),
            (json!({"id": "painter", "architecture": {"output_modalities": ["image"]}}), None),
            (json!({"nothing": 1}), None),
        ] {
            assert_eq!(Found::read(&model), expected, "{model}");
        }
    }

    #[tokio::test]
    async fn keeps_a_list_until_there_is_a_new_one_or_the_key_is_refused() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let answer = Arc::new(std::sync::Mutex::new((StatusCode::OK, "a")));
        let given = answer.clone();
        let list = async move || {
            let (status, id) = *given.lock().unwrap();
            (status, axum::Json(json!({"data": [{"id": id}]})))
        };
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/models", socket.local_addr().unwrap());
        let app = axum::Router::new().route("/models", axum::routing::get(list));
        tokio::spawn(async move { axum::serve(socket, app).await });

        let place =
            Place { provider: "x".to_owned(), url, api: Api::ChatCompletions, key: None, headers: IndexMap::new() };
        let lists = Lists::new(reqwest::Client::new());
        let ids = async || {
            let listed = lists.at(vec![place.clone()]).await;
            listed.get("x").map(|found| found.iter().map(|found| found.id.clone()).collect::<String>())
        };
        assert_eq!(ids().await.as_deref(), Some("a"));
        for (status, id, is_new, expected) in [
            (StatusCode::OK, "a", false, Some("a")),
            (StatusCode::OK, "b", true, Some("b")),
            (StatusCode::BAD_GATEWAY, "c", false, Some("b")),
            (StatusCode::UNAUTHORIZED, "c", true, None),
            (StatusCode::OK, "c", true, Some("c")),
        ] {
            *answer.lock().unwrap() = (status, id);
            assert_eq!(lists.ask(vec![place.clone()]).await, is_new, "{status} {id}");
            assert_eq!(ids().await.as_deref(), expected, "{status} {id}");
        }
    }
}
