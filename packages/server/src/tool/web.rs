//! Lets the agent read pages and search the web.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat};
use futures_util::{FutureExt, StreamExt};
use regex::Regex;
use reqwest::header::{self, HeaderMap};
use reqwest::{Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::LazyLock;
use url::Url;

use super::{Call, Failure, Output, Tool, fields, given};
use crate::form::{Choice as Answer, Field, Kind, New};
use crate::page;
use crate::permission::Wish;
use crate::run::USER_AGENT;
use crate::session::Effect;
use crate::session::message::Problem;
use crate::websearch::{self, Choice, Found, Hit, Why};

const MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;
/// How long the user has to choose a service.
const CHOOSING: Duration = Duration::from_secs(60);

/// Some sites only answer browsers.
const LIKE_A_BROWSER: &str = concat!(
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ",
    env!("CARGO_PKG_NAME"),
    "/",
    env!("CARGO_PKG_VERSION")
);

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Fetch {
    url: String,
    #[serde(default)]
    format: Format,
    /// In seconds.
    #[serde(default, deserialize_with = "timeout")]
    timeout: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename = r#""text" | "markdown" | "html""#, rename_all = "lowercase")]
enum Format {
    Text,
    #[default]
    Markdown,
    Html,
}

fn timeout<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<f64>, D::Error> {
    let refuse = |what| Err(serde::de::Error::custom(format!("Expected a value {what}")));
    match f64::deserialize(input)? {
        ..=0.0 => refuse("greater than 0"),
        seconds if seconds > 120.0 => refuse("less than or equal to 120"),
        seconds => Ok(Some(seconds)),
    }
}

impl Format {
    fn accept(self) -> &'static str {
        match self {
            Self::Markdown => {
                "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
            }
            Self::Text => "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1",
            Self::Html => {
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
            }
        }
    }
}

/// Not a fault of the tool: the page or the address is to blame.
fn fault(message: impl Into<String>) -> Failure {
    Problem::new("unknown", message).into()
}

fn unreachable(error: &reqwest::Error) -> Failure {
    let why = std::iter::successors(std::error::Error::source(error), |error| error.source()).last();
    let why = why.map_or_else(|| error.to_string(), ToString::to_string);
    fault(format!("Transport: {why} (GET {})", error.url().map(Url::as_str).unwrap_or_default()))
}

/// Reads an address. Rules see it as it is written, so `https://good@evil` must not get past them.
fn address(text: &str) -> Result<Url, Failure> {
    let url = Url::parse(text).map_err(|_| fault("Invalid URL"))?;
    if !["http", "https"].contains(&url.scheme()) {
        return Err(fault("URL must use http:// or https://"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(fault("URL must not include credentials"));
    }
    Ok(url)
}

/// What "always" allows: everything on the site. An odd address only stands for itself.
pub(super) fn site(url: &str) -> Vec<String> {
    static ORIGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(https?://[^/\\?#@\s*]+)(?:[/\\?#]|$)").unwrap());
    match ORIGIN.captures(url) {
        Some(found) => vec![found[1].to_owned(), format!("{}/*", &found[1])],
        // These would stand for more than one address.
        None if url.contains(['*', '?']) => vec![],
        None => vec![url.to_owned()],
    }
}

fn is_picture(kind: &str) -> bool {
    kind.starts_with("image/") && !["image/svg+xml", "image/vnd.fastbidsheet"].contains(&kind)
}

fn is_text(kind: &str) -> bool {
    let known = ["", "application/json", "application/xml", "application/javascript", "application/x-javascript"];
    known.contains(&kind) || kind.starts_with("text/") || kind.ends_with("+json") || kind.ends_with("+xml")
}

pub struct WebFetch;

impl WebFetch {
    /// Follows redirects by itself, because the rules have to agree with each new address.
    async fn get(
        &self,
        call: &Call<'_>,
        url: &str,
        input: &Value,
        format: Format,
        agent: &str,
    ) -> Result<Response, Failure> {
        let mut url = address(url)?;
        for _ in 0..=MAX_REDIRECTS {
            let request = call.turn.engine.web.get(url.clone()).header(header::USER_AGENT, agent);
            let request =
                request.header(header::ACCEPT, format.accept()).header(header::ACCEPT_LANGUAGE, "en-US,en;q=0.9");
            let answer = request.send().await.map_err(|error| unreachable(&error))?;
            let status = answer.status().as_u16();
            let next = answer.headers().get(header::LOCATION).filter(|_| matches!(status, 301 | 302 | 303 | 307 | 308));
            let Some(next) = next else { return Ok(answer) };
            let next = next.to_str().ok().and_then(|next| url.join(next).ok()).ok_or_else(|| fault("Invalid URL"))?;
            let mut next = address(next.as_str())?;
            next.set_fragment(None);
            let mut metadata = input.clone();
            metadata["url"] = next.as_str().into();
            let wish =
                Wish { action: "webfetch", resources: vec![next.to_string()], save: vec![], metadata: Some(metadata) };
            let effect = call.turn.engine.permissions.judge(&call.asker, &wish).await?;
            if effect == Effect::Deny {
                return Err(Problem::new("permission.rejected", "Permission denied: webfetch").into());
            }
            url = next;
        }
        Err(fault(format!("Too many redirects (more than {MAX_REDIRECTS})")))
    }

    async fn fetch(
        &self,
        call: &Call<'_>,
        url: &str,
        input: &Value,
        format: Format,
    ) -> Result<(String, String), Failure> {
        let mut answer = self.get(call, url, input, format, LIKE_A_BROWSER).await?;
        let is_puzzle = |headers: &HeaderMap| headers.get("cf-mitigated").is_some_and(|value| value == "challenge");
        if answer.status() == StatusCode::FORBIDDEN && is_puzzle(answer.headers()) {
            // It knows better than to believe in this browser, so be plain.
            answer = self.get(call, url, input, format, USER_AGENT).await?;
        }
        if !answer.status().is_success() {
            let (status, url) = (answer.status().as_u16(), answer.url());
            return Err(fault(format!("StatusCode: non 2xx status code ({status} GET {url})")));
        }
        let kind = answer.headers().get(header::CONTENT_TYPE).and_then(|kind| kind.to_str().ok());
        let kind = kind.unwrap_or_default().to_owned();
        let essence = kind.split(';').next().unwrap_or_default().trim().to_lowercase();
        if is_picture(&essence) {
            return Err(fault(format!("Unsupported fetched image content type: {essence}")));
        }
        if !is_text(&essence) {
            return Err(fault(format!("Unsupported fetched file content type: {essence}")));
        }
        let mut bytes = vec![];
        let mut stream = answer.bytes_stream();
        while let Some(piece) = stream.next().await {
            bytes.extend(piece.map_err(|error| unreachable(&error))?);
            if bytes.len() > MAX_BYTES {
                return Err(fault(format!("Response too large (exceeds {MAX_BYTES} byte limit)")));
            }
        }
        Ok((String::from_utf8_lossy(&bytes).into_owned(), kind))
    }
}

#[async_trait]
impl Tool for WebFetch {
    fn name(&self) -> &'static str {
        "webfetch"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Fetch { url: given, format, timeout } = call.arguments(self.name(), input.clone())?;
        let mut metadata = input;
        metadata["format"] = json!(match format {
            Format::Text => "text",
            Format::Markdown => "markdown",
            Format::Html => "html",
        });
        // The part behind `#` is never sent, and would keep a rule for this page from matching.
        let url = given.split('#').next().unwrap_or_default();
        address(url)?;
        let wish = Wish {
            action: self.name(),
            resources: vec![url.to_owned()],
            save: site(url),
            metadata: Some(metadata.clone()),
        };
        call.ask(wish).await?;
        let patience = Duration::from_secs_f64(timeout.unwrap_or(30.0));
        let fetched = tokio::time::timeout(patience, self.fetch(call, url, &metadata, format)).await;
        let (text, kind) = fetched.unwrap_or_else(|_| Err(fault("Request timed out")))?;
        let is_page = kind.contains("text/html");
        let convert = move || match format {
            Format::Markdown if is_page => page::markdown(&text),
            Format::Text if is_page => page::text(&text),
            _ => text,
        };
        let text = tokio::task::spawn_blocking(convert).await.map_err(|error| fault(error.to_string()))?;
        let output = Output::text(text.clone()).with("contentType", kind.clone());
        Ok(output.giving(call, || json!({"contentType": kind, "output": text})))
    }
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Question {
    query: String,
}

pub struct WebSearch;

impl WebSearch {
    /// Asks the user which service may be used. Everybody who waits gets the same answer.
    async fn choose(&self, call: &Call<'_>) -> Result<Choice, Failure> {
        let search = &call.turn.engine.search;
        let _alone = search.choosing.lock().await;
        if let Some(choice) = search.choice(&call.turn.entries).await? {
            return Ok(choice);
        }
        let providers = search.providers();
        let option = |value: &str, label: String| Answer { value: value.to_owned(), label, description: None };
        let ask = async |title: &str, key: &str, question: &str, options: Vec<Answer>| {
            let field = Field {
                description: Some(question.to_owned()),
                required: Some(true),
                custom: Some(false),
                options: Some(options),
                ..Field::new(key.to_owned(), Kind::String)
            };
            let metadata = Some(fields(json!({"kind": "websearch.provider"})));
            let form = New { id: None, title: title.to_owned(), metadata, fields: vec![field] };
            let log = &call.turn.log;
            let answer = call.turn.engine.forms.ask(&log.session, log.location.clone(), form).await?;
            let answer = answer.answer().and_then(|answer| Some(answer.get(key)?.as_str()?.to_owned()));
            answer.ok_or_else(|| Failure::new("Web search cancelled"))
        };
        let names: Vec<_> = providers.iter().map(|provider| provider.name).collect();
        let options = vec![
            option("allow", format!("Allow search via {}", names.join(", "))),
            option("choose", "Choose another provider".to_owned()),
            option("disable", "Disable web search".to_owned()),
        ];
        let question = "Allow Thinkite to search the web for up-to-date information?";
        let choice = match ask("Web Search", "choice", question, options).await?.as_str() {
            "disable" => Choice::Off,
            "choose" => {
                let options = providers.iter().map(|one| option(one.id, one.name.to_owned())).collect();
                let question = "Choose a provider for web search.";
                Choice::One(ask("Choose a web search provider", "provider", question, options).await?)
            }
            _ => Choice::Random,
        };
        search.choose(&choice).await?;
        Ok(choice)
    }
}

#[async_trait]
impl Tool for WebSearch {
    fn name(&self) -> &'static str {
        "websearch"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Question { query } = call.arguments(self.name(), input.clone())?;
        let save = vec!["*".to_owned()];
        call.ask(Wish { action: self.name(), resources: vec![query.clone()], save, metadata: Some(input) }).await?;
        let search = &call.turn.engine.search;
        let choice = match search.choice(&call.turn.entries).await? {
            Some(choice) => choice,
            None => {
                let chosen = tokio::time::timeout(CHOOSING, self.choose(call)).await;
                let chosen = chosen.ok().and_then(Result::ok);
                chosen.ok_or_else(|| Failure::new(format!("Unable to search the web for {query}")))?
            }
        };
        let tell = |provider: &'static websearch::Provider| {
            // The search matters more than what is shown about it.
            call.progress(fields(json!({"provider": provider.id}))).map(drop).boxed()
        };
        let found = search.search(&query, None, Some(choice), Some(&call.turn.log.session), &tell).await;
        let Found { provider, results } = found.map_err(|problem| explain(problem, &query))?;
        let text = match results.is_empty() {
            true => "No search results found. Please try a different query.".to_owned(),
            false => results.iter().map(shown).collect::<Vec<_>>().join("\n\n"),
        };
        let value = || results.iter().map(value).collect();
        Ok(Output::text(text).with("provider", provider).giving(call, value))
    }
}

/// A result for a script.
fn value(hit: &Hit) -> Value {
    given(json!({"url": hit.url, "title": hit.title, "published": hit.time.published, "content": hit.content}))
}

fn shown(hit: &Hit) -> String {
    let title = hit.title.as_ref().unwrap_or(&hit.url);
    let time = hit.time.published.and_then(DateTime::from_timestamp_millis);
    let time = time.map(|time| format!("\nPublished: {}", time.to_rfc3339_opts(SecondsFormat::Millis, true)));
    let content = hit.content.as_ref().map(|content| format!("\n\n{content}"));
    format!("## [{title}]({}){}{}", hit.url, time.unwrap_or_default(), content.unwrap_or_default())
}

fn explain(problem: websearch::Problem, query: &str) -> Failure {
    let (provider, why) = match problem {
        websearch::Problem::Undecided | websearch::Problem::Unknown(_) => {
            return Failure::new("No web search provider is configured. Connect a provider or set a search API key.");
        }
        websearch::Problem::Off => {
            return Failure::new("Web search is disabled. Set websearch.provider or choose a provider to enable it.");
        }
        websearch::Problem::Failed { provider, why } => (provider, why),
    };
    let message = match why {
        Why::Said(text) => format!("Web search failed: {text}"),
        Why::Status(status, _) => match status.as_u16() {
            429 => "Web search rate limited (HTTP 429)".to_owned(),
            401 => "Web search authentication failed (HTTP 401)".to_owned(),
            status => format!("Web search request failed (HTTP {status})"),
        },
        Why::Other(why) => {
            tracing::info!(provider, why, "a search failed");
            format!("Unable to search the web for {query}")
        }
    };
    Failure::new(message).with("provider", provider)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_always_covers() {
        assert_eq!(site("https://a.b/c?d=e"), ["https://a.b", "https://a.b/*"]);
        assert_eq!(site("https://a.b@evil.com/"), ["https://a.b@evil.com/"]);
        assert!(site("https://*").is_empty());
        assert!(address("https://a.b@evil.com/").is_err() && address("file:///etc/passwd").is_err());
    }
}
