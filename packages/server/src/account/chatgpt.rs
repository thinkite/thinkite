//! Sign in with ChatGPT: what OpenAI's models do counts towards the plan of the user.
//! <https://developers.openai.com/siwc/token-sharing-open-source>

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::anyhow;
use async_trait::async_trait;
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use reqwest::header::CONTENT_TYPE;
use reqwest::{Client, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use url::Url;
use url::form_urlencoded::Serializer;

use super::login::{Exchange, Logins};
use super::method::Method;
use super::store::{Credential, Secret, Store};
use crate::error::{Error, Result};
use crate::id;
use crate::paths::setting;

/// The provider that one can use this way.
pub const PROVIDER: &str = "openai";
pub const METHOD: &str = "chatgpt";
/// What somebody new calls itself. The browser brings back a name of its own, which later logins use, so that the user sees
/// one app in the settings of ChatGPT.
const NEWCOMER: &str = "dynamic_agent_client";
/// Without this one may know who the user is, but not use the plan.
const SHARING: &str = "chatgpt.tokens.use.direct";
/// What the tokens are for.
const RESOURCE: &str = "https://api.openai.com/v1";
const PATIENCE: Duration = Duration::from_secs(15);
/// A token is renewed so long before it ends.
const MARGIN: Duration = Duration::from_secs(3 * 60);
const CALLBACK: &str = "/auth/callback";

/// Where the models are. Another address is for tests.
pub fn base() -> String {
    setting("CHATGPT_API").unwrap_or_else(|| RESOURCE.to_owned())
}

fn issuer() -> String {
    setting("CHATGPT_ISSUER").unwrap_or_else(|| "https://auth.openai.com".to_owned())
}

pub fn method() -> Method {
    Method::OAuth { id: METHOD.to_owned(), label: "ChatGPT".to_owned() }
}

/// Whether requests with this count towards a plan.
pub fn is_plan(secret: &Secret) -> bool {
    matches!(secret, Secret::OAuth { method, .. } if method == METHOD)
}

/// Whether the user has to sign in again.
pub fn has_ended(secret: &Secret) -> bool {
    is_plan(secret) && matches!(secret, Secret::OAuth { refresh, .. } if refresh.is_empty())
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: String,
    id_token: Option<String>,
    expires_in: Option<i64>,
}

impl Tokens {
    fn secret(self, client: &str) -> Secret {
        Secret::OAuth {
            method: METHOD.to_owned(),
            refresh: self.refresh_token,
            access: self.access_token,
            expires: id::now() + self.expires_in.unwrap_or(3600) * 1000,
            metadata: json!({"clientID": client}).as_object().cloned(),
        }
    }
}

enum Trouble {
    /// They do not take what we have.
    Refused(String),
    Other(String),
}

impl Trouble {
    fn message(self) -> String {
        match self {
            Self::Refused(message) | Self::Other(message) => message,
        }
    }
}

async fn post(client: &Client, path: &str, fields: &[(&str, &str)]) -> Result<Value, Trouble> {
    let body = Serializer::new(String::new()).extend_pairs(fields).finish();
    let request = client.post(format!("{}/api/accounts/oauth/{path}", issuer())).timeout(PATIENCE);
    let request = request.header(CONTENT_TYPE, "application/x-www-form-urlencoded").body(body);
    let answer = request.send().await.map_err(|error| Trouble::Other(error.to_string()))?;
    let status = answer.status();
    let body: Value = answer.json().await.unwrap_or_default();
    if status.is_success() {
        return Ok(body);
    }
    let said = ["/error_description", "/error/message", "/error"].iter().find_map(|at| body.pointer(at)?.as_str());
    let message = format!("OpenAI refused the sign-in: {}", said.unwrap_or(status.as_str()));
    match status {
        StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED => Err(Trouble::Refused(message)),
        _ => Err(Trouble::Other(message)),
    }
}

async fn tokens(client: &Client, fields: &[(&str, &str)]) -> Result<(Tokens, Value), Trouble> {
    let body = post(client, "token", fields).await?;
    let tokens = Tokens::deserialize(&body).map_err(|_| Trouble::Other("OpenAI sent no tokens".to_owned()))?;
    Ok((tokens, body))
}

/// What a login needs once the browser is back.
struct Started {
    client: Client,
    accounts: Arc<Store>,
    registered: Option<String>,
    redirect: String,
    verifier: String,
    nonce: String,
}

#[async_trait]
impl Exchange for Started {
    async fn exchange(&self, fields: &HashMap<String, String>) -> Result<(), String> {
        let named = fields.get("client_id");
        let (Some(code), Some(client)) = (fields.get("code"), self.registered.as_ref().or(named)) else {
            return Err("Paste the whole address that the browser shows".to_owned());
        };
        if named.is_some_and(|named| named != client) {
            return Err("ChatGPT answered another app. Sign in again.".to_owned());
        }
        let wanted = [
            ("grant_type", "authorization_code"),
            ("client_id", client),
            ("code", code),
            ("code_verifier", &self.verifier),
            ("redirect_uri", &self.redirect),
            ("resource", RESOURCE),
        ];
        let (tokens, body) = tokens(&self.client, &wanted).await.map_err(Trouble::message)?;
        if !body["scope"].as_str().unwrap_or_default().split(' ').any(|scope| scope == SHARING) {
            return Err("ChatGPT did not allow Thinkite to use your plan. Sign in again and allow it.".to_owned());
        }
        let person = person(tokens.id_token.as_deref().unwrap_or_default(), client, &self.nonce)?;
        let label = person["email"].as_str().map(str::to_owned);
        let stored = self.accounts.create(PROVIDER, "ChatGPT", label, tokens.secret(client)).await;
        stored.map_err(|error| error.to_string())?;
        self.accounts.keep_registered(client).await.map_err(|error| error.to_string())
    }
}

/// Reads who signed in. The signature does not matter, because the token comes straight from OpenAI (OpenID Connect Core,
/// 3.1.3.7), but it has to be for us and for this login.
fn person(token: &str, client: &str, nonce: &str) -> Result<Value, String> {
    let claims = token.split('.').nth(1).and_then(|part| BASE64_URL_SAFE_NO_PAD.decode(part).ok());
    let claims: Value = claims.and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
    let audience = &claims["aud"];
    let is_ours = audience == client || audience.as_array().is_some_and(|all| all.contains(&client.into()));
    let is_fresh = claims["exp"].as_i64().is_some_and(|end| end * 1000 > id::now());
    if claims["iss"] != issuer() || claims["nonce"] != nonce || !is_ours || !is_fresh {
        return Err("OpenAI sent a proof of identity that is not for this sign-in".to_owned());
    }
    Ok(claims)
}

/// Starts a login. The answer says where the user has to go.
pub async fn begin(logins: &Logins, accounts: Arc<Store>, client: Client) -> Result<Value> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await;
    let listener = listener.map_err(|error| Error::login(format!("Cannot listen for the login: {error}")))?;
    let redirect = format!("http://127.0.0.1:{}{CALLBACK}", listener.local_addr()?.port());
    let [verifier, state, nonce] = rand::random::<[[u8; 32]; 3]>().map(|bytes| BASE64_URL_SAFE_NO_PAD.encode(bytes));
    let host = format!("urn:uuid:{}", accounts.host().await?);
    // It belongs to one ChatGPT account. A login that is not finished may have been with another one, or the user has removed
    // the app there, so the next login is a new one.
    let registered = accounts.take_registered().await?;
    let fields = [
        ("client_id", registered.as_deref().unwrap_or(NEWCOMER)),
        ("ext_agent_host_id", &host),
        ("response_type", "code"),
        ("redirect_uri", &redirect),
        ("scope", &format!("openid profile email offline_access resource.invoke {SHARING}")),
        ("resource", RESOURCE),
        ("state", &state),
        ("nonce", &nonce),
        ("code_challenge_method", "S256"),
        ("code_challenge", &BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier))),
    ];
    let url = Url::parse_with_params(&format!("{}/api/accounts/authorize", issuer()), fields);
    let mut url = url.map_err(|error| anyhow!(error))?;
    if registered.is_none() {
        url.query_pairs_mut().append_pair("agent_name_hint", "Thinkite");
    }
    let started = Started { client, accounts, registered, redirect, verifier, nonce };
    Ok(logins.begin("ChatGPT", PROVIDER.to_owned(), &url, (listener, CALLBACK.to_owned()), Box::new(started)))
}

fn is_due(account: &Credential) -> bool {
    let Secret::OAuth { expires, .. } = &account.secret else { return false };
    is_plan(&account.secret) && !has_ended(&account.secret) && *expires < id::now() + MARGIN.as_millis() as i64
}

/// Gets a new token if the old one is about to end. Each renewal makes the last one worthless, so one at a time does it.
pub async fn renew(accounts: &Store, client: &Client) -> Result<()> {
    if !accounts.all().iter().any(is_due) {
        return Ok(());
    }
    let _one = accounts.renewing.lock().await;
    // A `thinkite run` beside this server may have been faster.
    accounts.reread().await?;
    let all = accounts.all();
    let Some(Credential { id, secret: Secret::OAuth { refresh, metadata, .. }, .. }) =
        all.iter().find(|one| is_due(one))
    else {
        return Ok(());
    };
    let name = metadata.as_ref().and_then(|known| known.get("clientID")?.as_str()).unwrap_or_default();
    let wanted =
        [("grant_type", "refresh_token"), ("client_id", name), ("refresh_token", refresh), ("resource", RESOURCE)];
    let secret = match tokens(client, &wanted).await {
        Ok((tokens, _)) => tokens.secret(name),
        Err(Trouble::Refused(message)) => {
            tracing::warn!(message, "the sign-in with ChatGPT has ended");
            let metadata = metadata.clone();
            let (refresh, access) = (String::new(), String::new());
            Secret::OAuth { method: METHOD.to_owned(), refresh, access, expires: 0, metadata }
        }
        Err(Trouble::Other(message)) => return Err(anyhow!(message).into()),
    };
    accounts.renew(id.clone(), secret).await
}

/// Tells OpenAI that the tokens are not needed any more. Without an answer they end by themselves.
pub async fn revoke(client: &Client, secret: &Secret) {
    let Secret::OAuth { refresh, metadata, .. } = secret else { return };
    if !is_plan(secret) || refresh.is_empty() {
        return;
    }
    let name = metadata.as_ref().and_then(|known| known.get("clientID")?.as_str()).unwrap_or_default();
    let wanted = [("token", refresh.as_str()), ("token_type_hint", "refresh_token"), ("client_id", name)];
    if let Err(trouble) = post(client, "revoke", &wanted).await {
        tracing::warn!(message = trouble.message(), "OpenAI was not told about the end of a sign-in");
    }
}
