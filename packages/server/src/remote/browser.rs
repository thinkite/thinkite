//! Signing in with Google. The account service talks to Google. The browser comes back here with a code, which gets a
//! session only together with a secret that never leaves this computer.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::anyhow;
use async_trait::async_trait;
use base64::Engine as _;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use url::Url;

use super::{Remote, service};
use crate::account::login::Exchange;
use crate::error::{Error, Result};

/// What the logins of this kind are kept under.
pub const LOGIN: &str = "google";
/// The account service lets the browser go back to this path only.
const CALLBACK: &str = "/callback";

struct Started {
    remote: Arc<Remote>,
    secret: String,
}

#[async_trait]
impl Exchange for Started {
    async fn exchange(&self, fields: &HashMap<String, String>) -> Result<(), String> {
        let code = fields.get("code").ok_or("there is no code")?;
        self.remote.sign_in_by_browser(code, &self.secret).await.map_err(|error| error.to_string())
    }
}

/// The answer says where the user has to go.
pub async fn begin(remote: Arc<Remote>) -> Result<Value> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await;
    let listener = listener.map_err(|error| Error::login(format!("Cannot listen for the login: {error}")))?;
    let back = format!("http://127.0.0.1:{}{CALLBACK}", listener.local_addr()?.port());
    let [secret, state] = rand::random::<[[u8; 32]; 2]>().map(|bytes| BASE64_URL_SAFE_NO_PAD.encode(bytes));
    let challenge = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(&secret));
    let fields = [("back", &back), ("challenge", &challenge), ("state", &state)];
    let url = Url::parse_with_params(&format!("{}/v1/sign-in/google", service::url()), fields);
    let url = url.map_err(|error| anyhow!(error))?;
    let started = Started { remote: remote.clone(), secret };
    Ok(remote.logins.begin("Google", LOGIN.to_owned(), &url, (listener, CALLBACK.to_owned()), Box::new(started)))
}
