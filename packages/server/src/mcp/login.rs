//! Accounts at remote tool servers. The user logs in with a browser, which comes back to a small page of ours.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow};
use async_trait::async_trait;
use axum::http::header;
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, AuthorizationMetadata, AuthorizationRequest, AuthorizationSession,
    CredentialRefreshGuard, CredentialStore, OAuthClientConfig, OAuthHttpClient, OAuthHttpClientFuture,
    OAuthHttpRequest, OAuthTokenResponse, StoredCredentials, default_oauth_http_client,
};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use tokio::net::TcpListener;
use url::Url;

use super::config::{Login, Remote};
use crate::account::Integration;
use crate::account::login::{Exchange, Logins, query};
use crate::account::method::Method;
use crate::account::store::{Credential, Secret, Store};
use crate::error::{Error, Result};
use crate::id;
use crate::lock::Locks;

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

/// What is needed to finish a login.
struct Started {
    name: String,
    integration: String,
    server: String,
    /// Where the user went.
    url: Url,
    session: AuthorizationSession,
    heard: Arc<Mutex<Heard>>,
    metadata: AuthorizationMetadata,
    accounts: Arc<Store>,
}

#[async_trait]
impl Exchange for Started {
    async fn exchange(&self, fields: &HashMap<String, String>) -> Result<(), String> {
        let code = fields.get("code").ok_or("The login server sent no code")?;
        let issuer = fields.get("iss").map(String::as_str);
        let token = self.session.handle_callback_with_issuer(code, &query(&self.url, "state"), issuer).await;
        let token = token.map_err(|error| self.heard.lock().unwrap().error.take().unwrap_or(error.to_string()))?;
        let token = Token::read(&token);
        // Without an issuer the crate goes by the address of the tokens.
        let issuer = self.metadata.issuer.as_ref().unwrap_or(&self.metadata.token_endpoint);
        let mut client = self.heard.lock().unwrap().client.take().unwrap_or_else(|| json!({}));
        if client["client_id"].is_null() {
            client["client_id"] = query(&self.url, "client_id").into();
        }
        client["issuer"] = issuer.as_str().into();
        let metadata = json!({
            "serverUrl": self.server,
            "tokenType": token.kind,
            "issuer": issuer,
            "discovery": {"authorizationServer": issuer, "resource": query(&self.url, "resource")},
            "client": client,
        });
        let secret = token.secret(self.integration.clone(), metadata.as_object().cloned());
        let stored = self.accounts.create(&self.integration, &self.name, None, secret).await;
        stored.map_err(|error| error.to_string())
    }

    fn is_from_app(&self) -> bool {
        false
    }
}

/// Starts a login. The answer says where the user has to go.
pub async fn begin(logins: &Logins, name: &str, server: &Remote, accounts: Arc<Store>) -> Result<Value> {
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
    let mut request =
        AuthorizationRequest::new(&returns[0]).with_client_name(env!("CARGO_PKG_NAME")).with_initial_scope_selection();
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

    let integration = integration_id(name, &server.url);
    let started = Started {
        name: name.to_owned(),
        integration: integration.clone(),
        server: server.url.clone(),
        url: url.clone(),
        session,
        heard,
        metadata,
        accounts,
    };
    Ok(logins.begin(name, integration, &url, (listener, path), Box::new(started)))
}
