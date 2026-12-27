//! Accounts at remote tool servers. The user logs in with a browser, which comes back to a small page of ours.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, anyhow};
use async_trait::async_trait;
use axum::extract::{RawQuery, State as Given};
use axum::http::{StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, AuthorizationMetadata, AuthorizationRequest, AuthorizationSession,
    CredentialRefreshGuard, CredentialStore, OAuthClientConfig, OAuthHttpClient, OAuthHttpClientFuture,
    OAuthHttpRequest, OAuthTokenResponse, StoredCredentials, default_oauth_http_client,
};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use url::Url;

use super::config::{Login, Remote};
use crate::account::Integration;
use crate::account::method::Method;
use crate::account::store::{Credential, Secret, Store};
use crate::error::{Error, Result};
use crate::id;
use crate::lock::Locks;

/// How long the user may take.
const PATIENCE: Duration = Duration::from_secs(10 * 60);
/// How long one can still ask how it went.
const KEPT: Duration = Duration::from_secs(60);
/// A token that does not say when it ends. The largest number that clients can read.
const FOREVER: i64 = 9_007_199_254_740_991;

/// The name of the account, which outlives the settings.
pub fn integration_id(name: &str, url: &str) -> String {
    let digest = Sha1::digest(format!("{name}\0{url}"));
    let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("mcp_{}", &digest[..16])
}

pub fn integration(name: &str, server: &Remote) -> Integration {
    let id = integration_id(name, &server.url);
    let login = Method::OAuth { id: id.clone(), label: name.to_owned() };
    Integration {
        methods: if server.oauth == Login::Possible(false) { vec![] } else { vec![login] },
        metadata: json!({"source": "mcp"}).as_object().cloned(),
        name: name.to_owned(),
        id,
    }
}

/// Passes requests of a login on, and remembers what the crate would keep for itself.
struct Listening {
    inner: Box<dyn OAuthHttpClient>,
    /// Where the browser may come back to.
    returns: Vec<String>,
    heard: Arc<Mutex<Heard>>,
}

#[derive(Default)]
struct Heard {
    /// What the login server knows us as.
    client: Option<Value>,
    /// The short name of what went wrong.
    error: Option<String>,
}

impl OAuthHttpClient for Listening {
    fn execute(&self, mut wanted: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        let kind = wanted.request.headers().get(header::CONTENT_TYPE);
        let registers = kind.is_some_and(|kind| kind == "application/json");
        if registers && let Ok(mut client) = serde_json::from_slice::<Value>(wanted.request.body()) {
            client["redirect_uris"] = json!(self.returns);
            *wanted.request.body_mut() = client.to_string().into_bytes();
        }
        Box::pin(async move {
            let answer = self.inner.execute(wanted).await?;
            let body = serde_json::from_slice::<Value>(answer.body()).unwrap_or_default();
            let mut heard = self.heard.lock().unwrap();
            if !answer.status().is_success() {
                heard.error = body["error"].as_str().map(str::to_owned);
            } else if registers {
                heard.client = Some(body);
            }
            Ok(answer)
        })
    }
}

fn listening(returns: Vec<String>, heard: Arc<Mutex<Heard>>) -> Result<Arc<Listening>> {
    let inner = default_oauth_http_client().context("cannot make a client for logins")?;
    Ok(Arc::new(Listening { inner: Box::new(inner), returns, heard }))
}

/// The account of one server, the way the crate wants it.
struct Account {
    integration: String,
    accounts: Arc<Store>,
    locks: Arc<Locks<String>>,
}

fn current(accounts: &Store, integration: &str) -> Option<Credential> {
    accounts.all().iter().find(|account| account.integration == integration).cloned()
}

#[async_trait]
impl CredentialStore for Account {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let Some(Credential { secret: Secret::OAuth { refresh, access, expires, metadata, .. }, .. }) =
            current(&self.accounts, &self.integration)
        else {
            return Ok(None);
        };
        let known = |key: &str| metadata.as_ref()?.get(key);
        let kind = known("tokenType").and_then(Value::as_str).unwrap_or("Bearer");
        let mut token = json!({"access_token": access, "token_type": kind});
        if !refresh.is_empty() {
            token["refresh_token"] = refresh.into();
        }
        // The crate wants to know how long it lasts from when on, but only the end is known.
        let hour = 60 * 60;
        // opencode writes 0 if the login server did not say.
        let received =
            (expires != 0 && expires < FOREVER).then(|| u64::try_from(expires / 1000 - hour).unwrap_or_default());
        if received.is_some() {
            token["expires_in"] = hour.into();
        }
        let broken = |error: serde_json::Error| AuthError::CredentialStoreError(error.to_string());
        let token: OAuthTokenResponse = serde_json::from_value(token).map_err(broken)?;
        let client = known("client").and_then(|client| client["client_id"].as_str()).unwrap_or_default();
        // Older logins of opencode did not write down the issuer, only where they had found it.
        let found = || known("discovery")?["authorizationServer"].as_str();
        let issuer = known("issuer").and_then(Value::as_str).or_else(found).map(str::to_owned);
        Ok(Some(StoredCredentials::new(client.to_owned(), Some(token), vec![], received).with_issuer(issuer)))
    }

    /// Only called for a renewed token.
    async fn save(&self, new: StoredCredentials) -> Result<(), AuthError> {
        let (Some(account), Some(token)) = (current(&self.accounts, &self.integration), new.token_response) else {
            return Ok(());
        };
        let Secret::OAuth { method, metadata, refresh, .. } = account.secret else { return Ok(()) };
        let mut token = Token::read(&token);
        if token.refresh.is_empty() {
            token.refresh = refresh;
        }
        let secret = token.secret(method, metadata);
        let renewed = self.accounts.renew(account.id, secret).await;
        renewed.map_err(|error| AuthError::CredentialStoreError(error.to_string()))
    }

    /// The account stays until the user removes it, even if this server has no use for it.
    async fn clear(&self) -> Result<(), AuthError> {
        Ok(())
    }

    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        Ok(Some(CredentialRefreshGuard::new(self.locks.lock(self.integration.clone()).await)))
    }
}

struct Token {
    access: String,
    refresh: String,
    expires: i64,
    kind: String,
}

impl Token {
    fn read(token: &OAuthTokenResponse) -> Self {
        let token = serde_json::to_value(token).unwrap_or_default();
        let text = |key: &str| token[key].as_str().unwrap_or_default().to_owned();
        let kind = match text("token_type") {
            kind if kind.eq_ignore_ascii_case("bearer") => "Bearer".to_owned(),
            kind => kind,
        };
        let expires = token["expires_in"].as_i64().map_or(FOREVER, |seconds| id::now() + seconds * 1000);
        Self { access: text("access_token"), refresh: text("refresh_token"), expires, kind }
    }

    fn secret(self, method: String, metadata: Option<Map<String, Value>>) -> Secret {
        Secret::OAuth { method, refresh: self.refresh, access: self.access, expires: self.expires, metadata }
    }
}

/// Signs the requests to a server, if there is an account for it.
pub async fn signer(
    name: &str,
    server: &Remote,
    accounts: &Arc<Store>,
    locks: &Arc<Locks<String>>,
) -> Result<Option<AuthorizationManager>> {
    let integration = integration_id(name, &server.url);
    if server.oauth == Login::Possible(false) || current(accounts, &integration).is_none() {
        return Ok(None);
    }
    let mut manager = manager(server, listening(vec![], Arc::default())?).await?;
    manager.set_credential_store(Account { integration, accounts: accounts.clone(), locks: locks.clone() });
    // Without this the token still works, but it cannot be renewed.
    match manager.initialize_from_store().await {
        Ok(true) => {
            let client = server.client();
            if let (Some(id), Some(secret)) = (client.client_id, client.client_secret) {
                let config = OAuthClientConfig::new(id, server.url.clone()).with_client_secret(secret);
                manager.configure_client(config).context("cannot use the client of the settings")?;
            }
        }
        Ok(false) => tracing::info!(name, "the account of a tool server is from another login server"),
        Err(error) => tracing::info!(name, %error, "the login server of a tool server cannot be found"),
    }
    Ok(Some(manager))
}

async fn manager(server: &Remote, http: Arc<Listening>) -> Result<AuthorizationManager> {
    let mut manager = AuthorizationManager::new_with_oauth_http_client(&*server.url, http)
        .await
        .map_err(|error| Error::login(error.to_string()))?;
    // Many servers do not say who answers.
    manager.set_allow_missing_response_issuer(true);
    if let Some(url) = server.client().auth_server_metadata_url {
        let metadata = async { reqwest::get(url).await?.error_for_status()?.json::<AuthorizationMetadata>().await };
        let metadata = metadata.await.map_err(|error| Error::login(format!("No description of the login: {error}")))?;
        manager.set_metadata(metadata);
    }
    Ok(manager)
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
    name: String,
    integration: String,
    server: String,
    created: i64,
    state: Mutex<State>,
    session: AuthorizationSession,
    /// What the browser has to bring back.
    secret: String,
    heard: Arc<Mutex<Heard>>,
    metadata: AuthorizationMetadata,
    accounts: Arc<Store>,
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
        let result = self.exchange(answer).await;
        self.set(match &result {
            Ok(()) => State::Complete,
            Err(message) => State::Failed(message.clone()),
        });
        self.done.cancel();
        Some(result)
    }

    async fn exchange(&self, answer: &str) -> Result<(), String> {
        let mut fields: HashMap<_, _> = url::form_urlencoded::parse(answer.as_bytes()).into_owned().collect();
        if fields.get("state").is_some_and(|state| *state != self.secret) {
            return Err("OAuth state mismatch".to_owned());
        }
        if let Some(error) = fields.remove("error_description").or_else(|| fields.remove("error")) {
            return Err(error);
        }
        let code = fields.get("code").ok_or("The login server sent no code")?;
        let issuer = fields.get("iss").map(String::as_str);
        let token = self.session.handle_callback_with_issuer(code, &self.secret, issuer).await;
        let token = token.map_err(|error| self.heard.lock().unwrap().error.take().unwrap_or(error.to_string()))?;
        let token = Token::read(&token);
        // Without an issuer the crate goes by the address of the tokens.
        let issuer = self.metadata.issuer.as_ref().unwrap_or(&self.metadata.token_endpoint);
        let mut client = self.heard.lock().unwrap().client.take().unwrap_or_else(|| json!({}));
        if client["client_id"].is_null() {
            let url = Url::parse(self.session.get_authorization_url()).map_err(|error| error.to_string())?;
            client["client_id"] = query(&url, "client_id").into();
        }
        client["issuer"] = issuer.as_str().into();
        let url = Url::parse(self.session.get_authorization_url()).map_err(|error| error.to_string())?;
        let metadata = json!({
            "serverUrl": self.server,
            "tokenType": token.kind,
            "issuer": issuer,
            "discovery": {"authorizationServer": issuer, "resource": query(&url, "resource")},
            "client": client,
        });
        let secret = token.secret(self.integration.clone(), metadata.as_object().cloned());
        let stored = self.accounts.create(&self.integration, &self.name, None, secret).await;
        stored.map(drop).map_err(|error| error.to_string())
    }
}

fn query(url: &Url, wanted: &str) -> String {
    url.query_pairs().find(|(key, _)| key == wanted).map(|(_, value)| value.into_owned()).unwrap_or_default()
}

/// The logins that are going on.
#[derive(Default)]
pub struct Logins(Arc<Mutex<HashMap<String, Arc<Attempt>>>>);

impl Logins {
    /// Prepares a login. The answer says where the user has to go.
    pub async fn begin(&self, name: &str, server: &Remote, accounts: Arc<Store>) -> Result<Value> {
        let client = server.client();
        let wanted = client.redirect_uri.as_ref().map(|url| Url::parse(url)).transpose();
        let wanted = wanted.map_err(|_| Error::login("Invalid MCP OAuth redirect_uri"))?;
        let port = client.callback_port.or(wanted.as_ref().and_then(Url::port)).unwrap_or_default();
        let listener = TcpListener::bind(("127.0.0.1", port)).await;
        let listener = listener.map_err(|error| Error::login(format!("Cannot listen for the login: {error}")))?;
        let port = listener.local_addr()?.port();
        let path = wanted.as_ref().map_or("/callback", |url| url.path()).to_owned();
        let returns = match client.redirect_uri {
            Some(url) => vec![url],
            None => ["127.0.0.1", "localhost"].map(|host| format!("http://{host}:{port}{path}")).to_vec(),
        };
        let refuse = |error: AuthError| Error::login(error.to_string());

        let heard = Arc::<Mutex<Heard>>::default();
        let mut manager = manager(server, listening(returns.clone(), heard.clone())?).await?;
        let metadata = manager.resolve_metadata().await.map_err(refuse)?.metadata;
        manager.set_metadata(metadata.clone());
        let mut request = AuthorizationRequest::new(&returns[0])
            .with_client_name(env!("CARGO_PKG_NAME"))
            .with_initial_scope_selection();
        if let Some(id) = client.client_id {
            request = request.with_preregistered_client(id);
        }
        if let Some(secret) = client.client_secret {
            request = request.with_client_secret(secret);
        }
        if let Some(scopes) = client.scope {
            request = request.with_scopes(scopes.split_whitespace());
        }
        let session = AuthorizationSession::new(manager, request).await.map_err(|(_, error)| refuse(error))?;
        let mut url = Url::parse(session.get_authorization_url()).map_err(|error| anyhow!(error))?;
        if url.host_str() == Some("accounts.google.com") {
            // Otherwise the token cannot be renewed.
            url.query_pairs_mut().append_pair("access_type", "offline");
        }

        let attempt = Arc::new(Attempt {
            name: name.to_owned(),
            integration: integration_id(name, &server.url),
            server: server.url.clone(),
            created: id::now(),
            state: Mutex::new(State::Waiting),
            secret: query(&url, "state"),
            session,
            heard,
            metadata,
            accounts,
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
        Ok(shown)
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

async fn answer(Given(attempt): Given<Arc<Attempt>>, RawQuery(query): RawQuery) -> Response {
    let query = query.unwrap_or_default();
    let has = |wanted: &str| url::form_urlencoded::parse(query.as_bytes()).any(|(key, _)| key == wanted);
    if !has("state") || !(has("code") || has("error")) {
        // A browser asks for all kinds of things.
        return (StatusCode::BAD_REQUEST, page("This is not an answer of the login server.")).into_response();
    }
    match attempt.finish(&query).await {
        Some(Ok(())) => page("You are logged in and can close this window.").into_response(),
        Some(Err(message)) => (StatusCode::BAD_REQUEST, page(&format!("The login failed: {message}"))).into_response(),
        None => (StatusCode::CONFLICT, page("This login is already done.")).into_response(),
    }
}

fn page(text: &str) -> Html<String> {
    let text = text.replace('&', "&amp;").replace('<', "&lt;");
    Html(format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Login</title>\
         <body style=\"font: 16px system-ui; display: grid; place-items: center; height: 90vh\"><p>{text}</p>"
    ))
}
