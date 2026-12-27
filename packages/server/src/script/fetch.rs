//! `fetch` for scripts. The same rules apply to it as to the tool that reads pages.

use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use futures_util::{Stream, StreamExt};
use psychoscript::{HostError, HostValue, HttpBody, StreamingResponse, TypedKind};
use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use tokio::time::Instant;
use url::Url;

use super::Reply;
use super::value::{query, string, type_error};

const PATIENCE: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 20;

#[derive(Clone, Copy, PartialEq)]
enum Redirect {
    Follow,
    Manual,
    Error,
}

/// What a script passed to `fetch`.
pub struct Request {
    /// The address as it was written.
    given: String,
    options: HostValue,
}

/// A request that can be sent.
pub struct Ready {
    /// The address that rules see. The part behind `#` is never sent, and would keep a rule for this page from matching.
    pub address: String,
    method: Method,
    headers: HeaderMap,
    body: Option<Bytes>,
    redirect: Redirect,
}

fn error(message: impl Into<String>) -> HostValue {
    HostError::new(message.into()).into()
}

fn body(value: Option<&HostValue>) -> Result<Option<(Bytes, bool)>, HostValue> {
    let plain = |bytes: Vec<u8>| Ok(Some((bytes.into(), false)));
    match value {
        None | Some(HostValue::Undefined | HostValue::Null) => Ok(None),
        Some(HostValue::SearchParams(pairs)) => Ok(Some((query(pairs).into(), true))),
        Some(HostValue::Bytes(bytes) | HostValue::Buffer(bytes)) => plain(bytes.clone()),
        Some(HostValue::TypedArray(array)) if array.kind() == TypedKind::ArrayBuffer => plain(array.to_vec()),
        Some(value @ (HostValue::String(_) | HostValue::Number(_) | HostValue::Bool(_))) => {
            plain(string(value).into_bytes())
        }
        _ => Err(type_error(
            "A fetch body must be a string, a Uint8Array, an ArrayBuffer, URLSearchParams, or a file from Bun.file().",
        )),
    }
}

fn headers(value: Option<&HostValue>) -> Result<HeaderMap, HostValue> {
    let pairs: Vec<(String, String)> = match value {
        Some(HostValue::Headers(pairs)) => pairs.clone(),
        Some(HostValue::Object(fields)) => {
            fields.iter().map(|(name, value)| (name.to_string_lossy().into_owned(), string(value))).collect()
        }
        Some(HostValue::Array(items)) => {
            let pair = |item: &Option<HostValue>| match item {
                Some(HostValue::Array(pair)) => match &pair[..] {
                    [Some(name), Some(value)] => Some((string(name), string(value))),
                    _ => None,
                },
                _ => None,
            };
            let pairs: Option<Vec<_>> = items.iter().map(pair).collect();
            pairs.ok_or_else(|| type_error("Header pairs must be a name and a value"))?
        }
        _ => vec![],
    };
    let mut headers = HeaderMap::new();
    for (name, value) in pairs {
        let read = HeaderName::try_from(&name).ok().zip(HeaderValue::from_str(value.trim()).ok());
        let (name, value) = read.ok_or_else(|| type_error(format!("Header '{name}' has invalid value: '{value}'")))?;
        headers.append(name, value);
    }
    Ok(headers)
}

impl Request {
    pub fn new(arguments: Vec<HostValue>) -> Self {
        let mut arguments = arguments.into_iter();
        let given = string(&arguments.next().unwrap_or_default());
        Self { given, options: arguments.next().unwrap_or_default() }
    }

    fn method(&self) -> String {
        match self.options.get("method") {
            None | Some(HostValue::Undefined) => "GET".to_owned(),
            Some(method) => string(method).to_uppercase(),
        }
    }

    /// What clients see of it.
    pub fn shown(&self) -> Value {
        json!({"method": self.method(), "url": self.given})
    }

    /// Looks at everything that can be wrong before the rules are asked.
    pub fn check(&self) -> Result<Ready, HostValue> {
        let body = body(self.options.get("body"))?;
        let address = self.given.split('#').next().unwrap_or_default().to_owned();
        if let Ok(url) = Url::parse(&address) {
            if url.scheme() == "file" {
                return Err(error("fetch cannot be used for filesystem access."));
            }
            // Rules see the address as it is written, so `https://good@evil` must not get past them.
            if !url.username().is_empty() || url.password().is_some() {
                return Err(type_error("fetch cannot be used with credentials in the URL."));
            }
            if url.scheme() == "opencode" {
                return Err(error("fetch cannot reach opencode:// URLs on this server."));
            }
        }
        let mut headers = headers(self.options.get("headers"))?;
        if matches!(body, Some((_, true))) && !headers.contains_key(header::CONTENT_TYPE) {
            let form = HeaderValue::from_static("application/x-www-form-urlencoded;charset=UTF-8");
            headers.insert(header::CONTENT_TYPE, form);
        }
        let method =
            Method::from_bytes(self.method().as_bytes()).map_err(|_| type_error("fetch() method is invalid"))?;
        if body.is_some() && matches!(method, Method::GET | Method::HEAD) {
            return Err(type_error("fetch() request with GET/HEAD/OPTIONS method cannot have body."));
        }
        let redirect = match self.options.get("redirect").and_then(HostValue::as_str) {
            Some("manual") => Redirect::Manual,
            Some("error") => Redirect::Error,
            _ => Redirect::Follow,
        };
        Ok(Ready { address, method, headers, body: body.map(|(bytes, _)| bytes), redirect })
    }
}

impl Ready {
    /// Sends it. `allows` says whether a redirect may lead to an address.
    pub async fn send<'a, F>(mut self, client: &Client, allows: F) -> Reply
    where
        F: Fn(String) -> BoxFuture<'a, Result<(), String>>,
    {
        let deadline = Instant::now() + PATIENCE;
        let mut url = Url::parse(&self.address).map_err(|_| type_error("fetch() URL is invalid"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(type_error("protocol must be http:, https: or s3:"));
        }
        for redirects in 0.. {
            let mut request = client.request(self.method.clone(), url.clone()).headers(self.headers.clone());
            if let Some(body) = &self.body {
                request = request.body(body.clone());
            }
            let answer = tokio::time::timeout_at(deadline, request.send()).await.map_err(|_| too_late())?;
            let answer = answer.map_err(|error| unreachable(&error))?;
            let status = answer.status();
            let next =
                answer.headers().get(header::LOCATION).filter(|_| matches!(status.as_u16(), 301..=303 | 307 | 308));
            let Some(next) = next.filter(|_| self.redirect != Redirect::Manual) else {
                return Ok(HostValue::Response(response(answer, &self.method, redirects > 0, deadline)));
            };
            if self.redirect == Redirect::Error {
                return Err(type_error(format!("fetch got a redirect from {url} with redirect: \"error\".")));
            }
            if redirects >= MAX_REDIRECTS {
                return Err(error(format!("Too many redirects (more than {MAX_REDIRECTS})")));
            }
            let next = next.to_str().ok().and_then(|next| url.join(next).ok());
            let mut next = next.ok_or_else(|| type_error("Invalid URL"))?;
            if !matches!(next.scheme(), "http" | "https") {
                return Err(error(format!("fetch cannot follow a redirect to {}: URLs.", next.scheme())));
            }
            if !next.username().is_empty() || next.password().is_some() {
                return Err(error("fetch cannot follow a redirect with credentials in the URL."));
            }
            next.set_fragment(None);
            allows(next.to_string()).await.map_err(error)?;
            self.redirected(status, &url, &next);
            url = next;
        }
        unreachable!("the loop only ends with a result")
    }

    /// Changes the request the way browsers do when they are sent elsewhere.
    fn redirected(&mut self, status: StatusCode, from: &Url, to: &Url) {
        let becomes_get = match status {
            StatusCode::SEE_OTHER => self.method != Method::HEAD,
            StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND => self.method == Method::POST,
            _ => false,
        };
        if becomes_get {
            (self.method, self.body) = (Method::GET, None);
            let about_the_body = [
                header::CONTENT_TYPE,
                header::CONTENT_LENGTH,
                header::CONTENT_ENCODING,
                header::CONTENT_LANGUAGE,
                header::CONTENT_LOCATION,
            ];
            about_the_body.iter().for_each(|name| drop(self.headers.remove(name)));
        }
        if from.origin() != to.origin() {
            let secrets = [header::AUTHORIZATION, header::COOKIE, header::PROXY_AUTHORIZATION];
            secrets.iter().for_each(|name| drop(self.headers.remove(name)));
        }
    }
}

fn too_late() -> HostValue {
    HostError::named("TimeoutError", "The operation timed out.").into()
}

fn unreachable(error: &reqwest::Error) -> HostValue {
    if error.is_connect() {
        return type_error("Unable to connect. Is the computer able to access the url?");
    }
    let causes = std::iter::successors(std::error::Error::source(error), |error| error.source());
    type_error(causes.last().map_or_else(|| error.to_string(), ToString::to_string))
}

fn response(answer: reqwest::Response, method: &Method, redirected: bool, deadline: Instant) -> StreamingResponse {
    let status = answer.status();
    let has_body = *method != Method::HEAD && !matches!(status.as_u16(), 204 | 205 | 304);
    let (url, headers) = (answer.url().to_string(), answer.headers().clone());
    let body = has_body.then(|| -> Box<dyn HttpBody> {
        let late = Box::pin(tokio::time::sleep_until(deadline));
        Box::new(Body { pieces: Some(answer.bytes_stream().boxed()), late })
    });
    let start = StreamingResponse::new(status.as_u16(), body)
        .with_url(url)
        .with_status_text(status.canonical_reason().unwrap_or_default())
        .with_redirected(redirected);
    headers.iter().fold(start, |response, (name, value)| {
        response.with_header(name.as_str(), String::from_utf8_lossy(value.as_bytes()))
    })
}

struct Body {
    pieces: Option<Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>>,
    late: Pin<Box<tokio::time::Sleep>>,
}

impl HttpBody for Body {
    fn poll_chunk(&mut self, context: &mut Context<'_>) -> Poll<Option<Result<Vec<u8>, HostValue>>> {
        let Some(pieces) = &mut self.pieces else { return Poll::Ready(None) };
        if let Poll::Ready(piece) = pieces.poll_next_unpin(context) {
            return Poll::Ready(piece.map(|piece| piece.map(Vec::from).map_err(|error| unreachable(&error))));
        }
        self.late.as_mut().poll(context).map(|()| {
            self.pieces = None;
            Some(Err(too_late()))
        })
    }

    fn cancel(&mut self, _: HostValue) {
        self.pieces = None;
    }
}
