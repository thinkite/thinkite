//! Logins with a browser, which comes back to a small page of ours.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::{RawQuery, State as Given};
use axum::http::header::USER_AGENT;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::{Error, Result};
use crate::id;

/// How long the user may take.
const PATIENCE: Duration = Duration::from_secs(10 * 60);
/// How long one can still ask how it went.
const KEPT: Duration = Duration::from_secs(60);

/// The browser asks the user whether to open the desktop app. The link is for those who said no.
const BACK: &str = "<p><a href=\"thinkite-desktop://open\">Open Thinkite</a></p>\
    <script>location.href = \"thinkite-desktop://open\"</script>";

/// What a login server wants for its tokens.
#[async_trait]
pub trait Exchange: Send + Sync {
    /// Gets the tokens for what the browser brought back, and keeps them.
    async fn exchange(&self, fields: &HashMap<String, String>) -> Result<(), String>;

    /// Whether the desktop app started it, and not the command line.
    fn is_from_app(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone, PartialEq)]
enum State {
    Waiting,
    /// The browser is back, and the login server is asked for the token.
    Busy,
    Complete,
    Failed(String),
    Expired,
}

/// A login that was started.
struct Attempt {
    integration: String,
    created: i64,
    state: Mutex<State>,
    /// What the browser has to bring back.
    secret: String,
    exchange: Box<dyn Exchange>,
    done: CancellationToken,
}

impl Attempt {
    fn time(&self) -> Value {
        json!({"created": self.created, "expires": self.created + PATIENCE.as_millis() as i64})
    }

    fn set(&self, state: State) {
        *self.state.lock().unwrap() = state;
    }

    /// Goes on with what the browser brought back. Nothing if somebody else was faster.
    async fn finish(&self, answer: &str) -> Option<Result<(), String>> {
        {
            let mut state = self.state.lock().unwrap();
            if *state != State::Waiting {
                return None;
            }
            *state = State::Busy;
        }
        let result = self.read(answer).await;
        self.set(match &result {
            Ok(()) => State::Complete,
            Err(message) => State::Failed(message.clone()),
        });
        self.done.cancel();
        Some(result)
    }

    async fn read(&self, answer: &str) -> Result<(), String> {
        let mut fields: HashMap<_, _> = url::form_urlencoded::parse(answer.as_bytes()).into_owned().collect();
        if fields.get("state").is_some_and(|state| *state != self.secret) {
            return Err("OAuth state mismatch".to_owned());
        }
        match fields.remove("error_description").or_else(|| fields.remove("error")) {
            Some(error) => Err(error),
            None => self.exchange.exchange(&fields).await,
        }
    }
}

pub fn query(url: &Url, wanted: &str) -> String {
    url.query_pairs().find(|(key, _)| key == wanted).map(|(_, value)| value.into_owned()).unwrap_or_default()
}

/// The logins that are going on.
#[derive(Default)]
pub struct Logins(Arc<Mutex<HashMap<String, Arc<Attempt>>>>);

impl Logins {
    /// Waits for the browser at `path`. The answer says that the user has to go to `url`.
    pub fn begin(
        &self,
        name: &str,
        integration: String,
        url: &Url,
        (listener, path): (TcpListener, String),
        exchange: Box<dyn Exchange>,
    ) -> Value {
        let attempt = Arc::new(Attempt {
            integration,
            created: id::now(),
            state: Mutex::new(State::Waiting),
            secret: query(url, "state"),
            exchange,
            done: CancellationToken::new(),
        });
        let id = id::ascending("con");
        self.0.lock().unwrap().insert(id.clone(), attempt.clone());
        let shown = json!({
            "attemptID": id,
            "url": url,
            "instructions": format!("Authorize {name} in your browser. This window will close automatically."),
            "mode": "auto",
            "paste": true,
            "time": attempt.time(),
        });
        tokio::spawn(wait(attempt, listener, path, self.0.clone(), id));
        shown
    }

    fn find(&self, integration: &str, id: &str) -> Result<Arc<Attempt>> {
        let attempts = self.0.lock().unwrap();
        let found = attempts.get(id).filter(|attempt| attempt.integration == integration).cloned();
        let missing = || Error::AttemptNotFound { integration: integration.to_owned(), id: id.to_owned() };
        found.ok_or_else(missing)
    }

    pub fn status(&self, integration: &str, id: &str) -> Result<Value> {
        let attempt = self.find(integration, id)?;
        let state = attempt.state.lock().unwrap().clone();
        let mut shown = json!({"status": match &state {
            State::Waiting | State::Busy => "pending",
            State::Complete => "complete",
            State::Failed(_) => "failed",
            State::Expired => "expired",
        }});
        if let State::Failed(message) = state {
            shown["message"] = message.into();
        }
        shown["time"] = attempt.time();
        Ok(shown)
    }

    pub fn cancel(&self, integration: &str, id: &str) {
        if self.find(integration, id).is_ok()
            && let Some(attempt) = self.0.lock().unwrap().remove(id)
        {
            attempt.done.cancel();
        }
    }

    /// Goes on with what the user copied: the whole address the browser was sent to, or only the code in it.
    pub async fn complete(&self, integration: &str, id: &str, pasted: Option<String>) -> Result<()> {
        let attempt = self.find(integration, id)?;
        let pasted = pasted.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty());
        let pasted = pasted.ok_or(Error::Invalid {
            message: "Authorization code is required".to_owned(),
            kind: Some("integration_code_required"),
            field: None,
        })?;
        let answer = match Url::parse(&pasted) {
            Ok(url) => url.query().unwrap_or_default().to_owned(),
            Err(_) => url::form_urlencoded::Serializer::new(String::new()).append_pair("code", &pasted).finish(),
        };
        match attempt.finish(&answer).await {
            Some(result) => result.map_err(Error::login),
            None => Err(Error::login("The login is already done")),
        }
    }
}

/// Waits for the browser, and forgets the login some time after it is done.
async fn wait(
    attempt: Arc<Attempt>,
    listener: TcpListener,
    path: String,
    attempts: Arc<Mutex<HashMap<String, Arc<Attempt>>>>,
    id: String,
) {
    let page = axum::Router::new().route(&path, get(answer)).with_state(attempt.clone());
    let done = attempt.done.clone();
    let serve = axum::serve(listener, page).with_graceful_shutdown(done.clone().cancelled_owned());
    let serve = tokio::spawn(serve.into_future());
    if tokio::time::timeout(PATIENCE, done.cancelled()).await.is_err() {
        let mut state = attempt.state.lock().unwrap();
        if *state == State::Waiting {
            *state = State::Expired;
        }
        done.cancel();
    }
    tokio::time::sleep(KEPT).await;
    serve.abort();
    attempts.lock().unwrap().remove(&id);
}

async fn answer(Given(attempt): Given<Arc<Attempt>>, headers: HeaderMap, RawQuery(query): RawQuery) -> Response {
    let query = query.unwrap_or_default();
    let has = |wanted: &str| url::form_urlencoded::parse(query.as_bytes()).any(|(key, _)| key == wanted);
    if !has("state") || !(has("code") || has("error")) {
        // A browser asks for all kinds of things.
        return (StatusCode::BAD_REQUEST, page("This is not an answer of the login server.")).into_response();
    }
    match attempt.finish(&query).await {
        Some(Ok(())) => {
            let Html(mut shown) = page("You are logged in and can close this window.");
            // The app on a phone closes the page itself.
            let is_phone =
                headers.get(USER_AGENT).is_some_and(|agent| agent.as_bytes().windows(6).any(|w| w == b"iPhone"));
            if attempt.exchange.is_from_app() && !is_phone {
                shown.push_str(BACK);
            }
            Html(shown).into_response()
        }
        Some(Err(message)) => (StatusCode::BAD_REQUEST, page(&format!("The login failed: {message}"))).into_response(),
        None => (StatusCode::CONFLICT, page("This login is already done.")).into_response(),
    }
}

fn page(text: &str) -> Html<String> {
    let text = text.replace('&', "&amp;").replace('<', "&lt;");
    Html(format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Login</title>\
         <body style=\"font: 16px system-ui; display: grid; place-content: center; text-align: center; height: 90vh\"><p>{text}</p>"
    ))
}
