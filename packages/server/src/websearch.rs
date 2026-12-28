//! Searches the web with one of several services. Most of them also answer without an account.

use std::collections::HashMap;
use std::convert::Infallible;
use std::env;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, bail};
use chrono::{DateTime, NaiveDate};
use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use rand::seq::IndexedRandom;
use reqwest::{RequestBuilder, Response, StatusCode, header};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};
use serde_with::skip_serializing_none;
use sse_stream::SseStream;

use crate::account::method::Method;
use crate::account::store::{Secret, Store};
use crate::account::{Connection, Integration};
use crate::config::Entry;
use crate::db::Database;
use crate::error::{Error, Result};
use crate::id;

const LIMIT: usize = 8;
const MAX_ANSWER: usize = 256 * 1024;
const PATIENCE: Duration = Duration::from_secs(25);
/// How long a service is left alone after it said that it has had enough.
const RATE_LIMITED: Duration = Duration::from_secs(60);
const USED_UP: Duration = Duration::from_secs(15 * 60);
/// Where the choice of the user is kept.
const KEY: &str = "websearch:provider";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    #[serde(skip)]
    variable: &'static str,
    #[serde(skip)]
    needs_key: bool,
}

const fn provider(id: &'static str, name: &'static str, variable: &'static str, needs_key: bool) -> Provider {
    Provider { id, name, variable, needs_key }
}

const PROVIDERS: [Provider; 6] = [
    provider("exa", "Exa", "EXA_API_KEY", false),
    provider("firecrawl", "Firecrawl", "FIRECRAWL_API_KEY", false),
    provider("parallel", "Parallel", "PARALLEL_API_KEY", false),
    provider("perplexity", "Perplexity", "PERPLEXITY_API_KEY", true),
    provider("tavily", "Tavily", "TAVILY_API_KEY", false),
    provider("tinyfish", "TinyFish", "TINYFISH_API_KEY", false),
];

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Hit {
    pub url: String,
    pub title: Option<String>,
    pub content: Option<String>,
    pub time: Time,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Time {
    pub published: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Found {
    #[serde(rename = "providerID")]
    pub provider: &'static str,
    pub results: Vec<Hit>,
}

/// Which service the user wants.
#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    Off,
    /// Any, and another one when it has had enough.
    Random,
    One(String),
}

impl Choice {
    fn read(value: &Value) -> Option<Self> {
        match value {
            Value::Bool(false) => Some(Self::Off),
            Value::String(id) if id == "random" => Some(Self::Random),
            Value::String(id) => Some(Self::One(id.clone())),
            _ => None,
        }
    }

    fn written(&self) -> Value {
        match self {
            Self::Off => false.into(),
            Self::Random => "random".into(),
            Self::One(id) => id.as_str().into(),
        }
    }
}

/// Why a search came to nothing.
#[derive(Debug, Clone)]
pub enum Problem {
    /// The user has not chosen a service yet.
    Undecided,
    Unknown(String),
    Off,
    Failed {
        provider: &'static str,
        why: Why,
    },
}

#[derive(Debug, Clone)]
pub enum Why {
    Status(StatusCode, Option<Duration>),
    /// The service itself says what is wrong.
    Said(String),
    Other(String),
}

impl From<anyhow::Error> for Why {
    fn from(error: anyhow::Error) -> Self {
        Self::Other(format!("{error:#}"))
    }
}

impl From<reqwest::Error> for Why {
    fn from(error: reqwest::Error) -> Self {
        Self::Other(error.without_url().to_string())
    }
}

impl Why {
    /// How long another service should be asked instead, if that helps.
    fn pause(&self) -> Option<Duration> {
        match self {
            Self::Status(StatusCode::TOO_MANY_REQUESTS, after) => Some(after.unwrap_or(RATE_LIMITED)),
            Self::Status(status, _) if matches!(status.as_u16(), 402 | 432) => Some(USED_UP),
            Self::Said(_) => Some(USED_UP),
            _ => None,
        }
    }
}

impl From<Problem> for Error {
    fn from(problem: Problem) -> Self {
        let (kind, field) = match &problem {
            Problem::Failed { provider, .. } => {
                return Self::Unavailable { message: problem.to_string(), service: provider };
            }
            Problem::Undecided => ("websearch_provider_required", Some("providerID")),
            Problem::Unknown(_) => ("websearch_provider_not_found", Some("providerID")),
            Problem::Off => ("websearch_disabled", None),
        };
        Self::Invalid { message: problem.to_string(), kind: Some(kind), field }
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Undecided => write!(f, "Web search provider is required"),
            Self::Unknown(id) => write!(f, "Web search provider not found: {id}"),
            Self::Off => write!(f, "Web search is disabled"),
            Self::Failed { provider, .. } => write!(f, "Web search request failed: {provider}"),
        }
    }
}

pub struct Search {
    client: reqwest::Client,
    db: Database,
    accounts: Arc<Store>,
    state: Mutex<State>,
    /// The user is only asked once, even if several searches wait.
    pub choosing: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct State {
    paused: HashMap<&'static str, (Instant, Why)>,
    /// A session stays with the service it was given.
    given: HashMap<Option<String>, &'static str>,
}

/// The accounts for these services, like those for models.
pub fn is_offered(provider: &str) -> bool {
    PROVIDERS.iter().any(|known| known.id == provider)
}

pub fn integrations() -> impl Iterator<Item = Integration> {
    PROVIDERS.iter().map(|provider| Integration {
        id: provider.id.to_owned(),
        name: provider.name.to_owned(),
        metadata: None,
        methods: vec![Method::Key { label: None }, Method::Env { names: vec![provider.variable.to_owned()] }],
    })
}

impl Search {
    pub fn new(client: reqwest::Client, db: Database, accounts: Arc<Store>) -> Self {
        Self { client, db, accounts, state: Mutex::default(), choosing: tokio::sync::Mutex::default() }
    }

    fn key(&self, provider: &Provider) -> Option<String> {
        let known = self.accounts.all();
        let own = known.iter().find(|credential| credential.integration == provider.id);
        let secret = own.map(|own| Connection::Account(own.clone())).and_then(|own| own.secret());
        match secret {
            Some(Secret::Key { key, .. }) => Some(key).filter(|key| !key.is_empty()),
            _ => env::var(provider.variable).ok().filter(|key| !key.is_empty()),
        }
    }

    pub fn providers(&self) -> Vec<&'static Provider> {
        PROVIDERS.iter().filter(|provider| !provider.needs_key || self.key(provider).is_some()).collect()
    }

    fn find(&self, id: &str) -> Option<&'static Provider> {
        self.providers().into_iter().find(|provider| provider.id == id)
    }

    /// What the settings say, or else what the user chose when asked.
    pub async fn choice(&self, entries: &[Entry]) -> Result<Option<Choice>> {
        let configured = entries.iter().rev().find_map(|entry| match entry {
            Entry::Document { info, .. } => info.websearch.as_ref(),
            Entry::Directory { .. } => None,
        });
        let configured = configured.and_then(|value| Choice::read(value.get("provider").unwrap_or(value)));
        match configured {
            Some(Choice::One(id)) if self.find(&id).is_none() => {}
            Some(choice) => return Ok(Some(choice)),
            None => {}
        }
        let read = |db: &rusqlite::Connection| {
            let query = "SELECT value FROM kv WHERE key = ?1";
            Ok(db.query_row(query, [KEY], |row| row.get::<_, Value>(0)).optional()?)
        };
        Ok(self.db.read(read).await?.as_ref().and_then(Choice::read))
    }

    pub async fn choose(&self, choice: &Choice) -> Result<()> {
        let value = choice.written().to_string();
        self.db
            .write(move |write| {
                let query = "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?1, ?2, ?3, ?3)
                             ON CONFLICT (key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated";
                write.execute(query, params![KEY, value, id::now()])?;
                Ok(())
            })
            .await
    }

    /// Searches with the service `wanted`, or with the one that was chosen. `tell` hears which one is asked.
    pub async fn search<'a>(
        &self,
        query: &str,
        wanted: Option<&str>,
        choice: Option<Choice>,
        session: Option<&str>,
        tell: &(dyn Fn(&'static Provider) -> BoxFuture<'a, ()> + Sync + 'a),
    ) -> Result<Found, Problem> {
        let ask = async |provider: &'static Provider| {
            let asked = tokio::time::timeout(PATIENCE, self.ask(provider, query)).await;
            asked.unwrap_or_else(|_| Err(Why::Other(format!("{} did not answer in time", provider.name))))
        };
        let one = match (wanted, choice) {
            (Some(id), _) => Some(self.find(id).ok_or_else(|| Problem::Unknown(id.to_owned()))?),
            (None, Some(Choice::One(id))) => Some(self.find(&id).ok_or(Problem::Undecided)?),
            (None, Some(Choice::Random)) => None,
            (None, Some(Choice::Off)) => return Err(Problem::Off),
            (None, None) => return Err(Problem::Undecided),
        };
        if let Some(provider) = one {
            tell(provider).await;
            let failed = |why| Problem::Failed { provider: provider.id, why };
            return Ok(Found { provider: provider.id, results: ask(provider).await.map_err(failed)? });
        }
        let session = session.map(str::to_owned);
        let mut tried = vec![];
        let mut problem = Problem::Undecided;
        while let Some(provider) = self.any(&session, &tried) {
            tell(provider).await;
            tried.push(provider.id);
            match ask(provider).await {
                Ok(results) => return Ok(Found { provider: provider.id, results }),
                Err(why) => {
                    let pause = why.pause();
                    problem = Problem::Failed { provider: provider.id, why: why.clone() };
                    let Some(pause) = pause else { break };
                    self.state.lock().unwrap().paused.insert(provider.id, (Instant::now() + pause, why));
                }
            }
        }
        if tried.is_empty() {
            // All of them have had enough. The one that is back first says why.
            let state = self.state.lock().unwrap();
            if let Some((provider, (_, why))) = state.paused.iter().min_by_key(|(_, (until, _))| *until) {
                return Err(Problem::Failed { provider, why: why.clone() });
            }
        }
        Err(problem)
    }

    fn any(&self, session: &Option<String>, tried: &[&str]) -> Option<&'static Provider> {
        let providers = self.providers();
        let mut state = self.state.lock().unwrap();
        state.paused.retain(|_, (until, _)| *until > Instant::now());
        let free: Vec<_> = providers
            .into_iter()
            .filter(|provider| !state.paused.contains_key(provider.id) && !tried.contains(&provider.id))
            .collect();
        let before = state.given.get(session).and_then(|id| free.iter().find(|provider| provider.id == *id));
        let provider = before.or_else(|| free.choose(&mut rand::rng())).copied()?;
        state.given.insert(session.clone(), provider.id);
        Some(provider)
    }

    pub fn forget(&self, session: &str) {
        self.state.lock().unwrap().given.remove(&Some(session.to_owned()));
    }

    async fn ask(&self, provider: &Provider, query: &str) -> Result<Vec<Hit>, Why> {
        let key = self.key(provider);
        let key = key.as_deref();
        let signed = |request: RequestBuilder| match key {
            Some(key) => request.bearer_auth(key),
            None => request,
        };
        match provider.id {
            "exa" => {
                let mut url = url::Url::parse("https://mcp.exa.ai/mcp").context("an address")?;
                if let Some(key) = key {
                    url.query_pairs_mut().append_pair("exaApiKey", key);
                }
                let result =
                    call(self.client.post(url), "web_search_exa", json!({"query": query, "numResults": LIMIT})).await?;
                Ok(first_text(&result).map(from_exa).unwrap_or_default())
            }
            "firecrawl" => {
                let request = signed(self.client.post("https://mcp.firecrawl.dev/v2/mcp"));
                let result = call(request, "firecrawl_search", json!({"query": query, "limit": LIMIT})).await?;
                let answer = first_text(&result).and_then(|text| serde_json::from_str::<Value>(text).ok());
                Ok(hits(answer.as_ref().map(|answer| &answer["data"]["web"]), "description", ""))
            }
            "parallel" => {
                let request = signed(self.client.post("https://search.parallel.ai/mcp"));
                let result =
                    call(request, "web_search", json!({"objective": query, "search_queries": [query]})).await?;
                Ok(hits(Some(&result["structuredContent"]["results"]), "excerpts", "publish_date"))
            }
            "perplexity" => {
                let request = signed(self.client.post("https://api.perplexity.ai/search"));
                let answer = request.json(&json!({"query": query, "max_results": LIMIT})).send().await?;
                let answer: Value = read(answer).await.map(|text| serde_json::from_str(&text))?.context("an answer")?;
                Ok(hits(Some(&answer["results"]), "snippet", "date"))
            }
            "tavily" => {
                let mut request = signed(self.client.post("https://api.tavily.com/search"));
                if key.is_none() {
                    request = request.header("X-Tavily-Access-Mode", "keyless");
                }
                let question =
                    json!({"query": query, "search_depth": "basic", "chunks_per_source": 3, "max_results": LIMIT});
                let answer = request.json(&question).send().await?;
                let answer: Value = read(answer).await.map(|text| serde_json::from_str(&text))?.context("an answer")?;
                Ok(hits(Some(&answer["results"]), "content", ""))
            }
            _ => {
                let open = || {
                    let request = self.client.post("https://agent.tinyfish.ai/mcp").header(header::ACCEPT, ACCEPT);
                    match key {
                        Some(key) => request.header("X-API-Key", key),
                        None => request.header("X-TinyFish-Access-Mode", "keyless"),
                    }
                };
                let mut request = open();
                if key.is_some() {
                    // Only those with an account have to introduce themselves first.
                    let about = json!({
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {"name": env!("CARGO_PKG_NAME"), "version": env!("CARGO_PKG_VERSION")},
                    });
                    let hello = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": about});
                    let answer = open().json(&hello).send().await?;
                    let session = answer.headers().get("mcp-session-id").cloned();
                    read(answer).await?;
                    let session = session.ok_or_else(|| anyhow!("TinyFish did not start a session"))?;
                    let ready = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
                    read(open().header("Mcp-Session-Id", &session).json(&ready).send().await?).await?;
                    request = request.header("Mcp-Session-Id", session);
                }
                let result = call(request, "search", json!({"query": query})).await?;
                let answer = first_text(&result).and_then(|text| serde_json::from_str::<Value>(text).ok());
                Ok(hits(answer.as_ref().map(|answer| &answer["results"]), "snippet", ""))
            }
        }
    }
}

const ACCEPT: &str = "application/json, text/event-stream";

/// Calls a tool of a service, which answers with JSON or with a feed of events.
async fn call(request: RequestBuilder, tool: &str, arguments: Value) -> Result<Value, Why> {
    let params = json!({"name": tool, "arguments": arguments});
    let question = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params});
    let answer = request.header(header::ACCEPT, ACCEPT).json(&question).send().await?;
    let result = result(&read(answer).await?).await?;
    if result["isError"] == true {
        let said: Vec<_> =
            result["content"].as_array().into_iter().flatten().filter_map(|item| item["text"].as_str()).collect();
        let nothing = || format!("{tool} returned an error");
        return Err(Why::Said(Some(said.join("\n")).filter(|said| !said.is_empty()).unwrap_or_else(nothing)));
    }
    Ok(result)
}

async fn read(answer: Response) -> Result<String, Why> {
    let status = answer.status();
    if !status.is_success() {
        let after = answer.headers().get(header::RETRY_AFTER).and_then(|after| after.to_str().ok());
        return Err(Why::Status(status, after.and_then(wait)));
    }
    let mut bytes = vec![];
    let mut stream = answer.bytes_stream();
    while let Some(piece) = stream.next().await {
        bytes.extend(piece?);
        if bytes.len() > MAX_ANSWER {
            return Err(Why::Other(format!("The answer is longer than {MAX_ANSWER} bytes")));
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Reads seconds or a date.
fn wait(after: &str) -> Option<Duration> {
    if let Ok(seconds) = after.trim().parse::<f64>() {
        return Duration::try_from_secs_f64(seconds).ok();
    }
    let until = httpdate::parse_http_date(after).ok()?;
    Some(until.duration_since(std::time::SystemTime::now()).unwrap_or_default())
}

/// The answer to the call. A feed may have other messages in front of it.
async fn result(body: &str) -> anyhow::Result<Value> {
    let mut messages: Vec<Value> = serde_json::from_str(body).into_iter().collect();
    if messages.is_empty() {
        // Some leave out the empty line at the end. The parser drops a whole piece if it stumbles over one line in it.
        let feed = format!("{body}\n\n");
        let lines = feed.split_inclusive('\n').map(|line| Ok::<_, Infallible>(line.as_bytes()));
        let events: Vec<_> = SseStream::from_bytes_stream(futures_util::stream::iter(lines)).collect().await;
        let texts = events.into_iter().flatten().filter_map(|event| event.data);
        messages.extend(texts.filter_map(|text| serde_json::from_str(&text).ok()));
    }
    let answer = messages.into_iter().find(|message| message.get("id").is_some() && message.get("method").is_none());
    let mut answer = answer.context("The service did not answer")?;
    if let Some(error) = answer.get("error").filter(|error| error.is_object()) {
        bail!("{}", error["message"].as_str().unwrap_or("The request failed"));
    }
    Ok(answer["result"].take())
}

fn first_text(result: &Value) -> Option<&str> {
    let items = result["content"].as_array()?;
    items.iter().filter_map(|item| item["text"].as_str()).find(|text| !text.is_empty())
}

fn time(text: &str) -> Option<i64> {
    let full = DateTime::parse_from_rfc3339(text).map(|time| time.timestamp_millis());
    let day = || NaiveDate::parse_from_str(text, "%Y-%m-%d").map(|day| day.and_time(Default::default()).and_utc());
    full.ok().or_else(|| Some(day().ok()?.timestamp_millis()))
}

fn hits(list: Option<&Value>, content: &str, date: &str) -> Vec<Hit> {
    let text = |value: &Value| match value {
        Value::Array(parts) => parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n\n"),
        value => value.as_str().unwrap_or_default().to_owned(),
    };
    let some = |value: &Value| Some(text(value)).filter(|text| !text.is_empty());
    let hit = |item: &Value| {
        let published = item[date].as_str().and_then(time);
        Some(Hit {
            url: some(&item["url"])?,
            title: some(&item["title"]),
            content: some(&item[content]),
            time: Time { published },
        })
    };
    list.and_then(Value::as_array).into_iter().flatten().filter_map(hit).collect()
}

/// Exa writes its results as text.
fn from_exa(text: &str) -> Vec<Hit> {
    let one = |block: &str| {
        let line = |name: &str| {
            let mut lines = block.lines().filter_map(|line| line.strip_prefix(name)?.strip_prefix(':'));
            lines.next().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty() && value != "N/A")
        };
        let content = ["Highlights:", "Text:"].iter().find_map(|name| {
            let at = if block.starts_with(name) { 0 } else { block.find(&format!("\n{name}"))? + 1 };
            Some(block[at + name.len()..].trim().to_owned()).filter(|content| !content.is_empty())
        });
        let published = line("Published").as_deref().and_then(time);
        Some(Hit { url: line("URL")?, title: line("Title"), content, time: Time { published } })
    };
    text.split("\n\n---\n\n").filter_map(one).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_of_exa() {
        let text = "Title: One\nURL: https://a.b/c\nPublished: 2026-01-02T00:00:00.000Z\nHighlights:\nFirst\n\nmore\
                    \n\n---\n\nTitle: N/A\nURL: https://d.e\nText: Short";
        let found = from_exa(text);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].content.as_deref(), Some("First\n\nmore"));
        assert_eq!((found[0].time.published, &found[1].title), (Some(1_767_312_000_000), &None));
        assert_eq!(found[1].content.as_deref(), Some("Short"));
    }

    #[tokio::test]
    async fn answers_in_a_feed() {
        let feed = "event: message\ndata: {\"method\":\"ping\",\"id\":3}\n\ndata: {\"id\":1,\"result\":{\"a\":1}}";
        assert_eq!(result(feed).await.unwrap(), json!({"a": 1}));
        assert_eq!(result(r#"{"id":1,"result":2}"#).await.unwrap(), json!(2));
        for odd in [
            ": hello\r\n\r\nid: 1\r\ndata: {\"id\":1,\r\ndata: \"result\":2}\r\n\r\n",
            "\u{feff}data:{\"id\":1,\"result\":2}\n",
            "nonsense\nretry: soon\nevent: a\nevent: b\ndata: {\"id\":1,\"result\":2}\n\n",
            "event: a\nevent: b\ndata: 1\n\ndata: {\"id\":1,\"result\":2}\n\n",
        ] {
            assert_eq!(result(odd).await.ok(), Some(json!(2)), "{odd}");
        }
        let error = result(r#"{"id":1,"error":{"message":"No"}}"#).await.unwrap_err();
        assert_eq!(error.to_string(), "No");
        assert!(result("hello").await.is_err());
    }

    #[test]
    fn when_to_try_another_one() {
        let status = |code| Why::Status(StatusCode::from_u16(code).unwrap(), wait("5"));
        assert_eq!(status(429).pause(), Some(Duration::from_secs(5)));
        assert_eq!(status(402).pause(), Some(USED_UP));
        assert_eq!(status(401).pause(), None);
        assert_eq!(Why::Said("no quota".to_owned()).pause(), Some(USED_UP));
    }
}
