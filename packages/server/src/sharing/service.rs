//! The account service, asked by a device for itself: it signs every request with its key.

use std::collections::BTreeMap;
use std::time::Duration;

use base64::Engine as _;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use iroh::SecretKey;
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::id;
use crate::paths::setting;

const URL: &str = "https://account.thinkite.dev";
/// The service sleeps when nobody needs it, and takes a moment to wake up.
pub const ANSWER: Duration = Duration::from_secs(20);

pub fn url() -> String {
    setting("ACCOUNT_URL").map_or_else(|| URL.to_owned(), |url| url.trim_end_matches('/').to_owned())
}

pub fn text(bytes: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

pub fn bytes(text: &str) -> anyhow::Result<Vec<u8>> {
    Ok(BASE64_URL_SAFE_NO_PAD.decode(text)?)
}

pub fn key(text: &str) -> anyhow::Result<[u8; 32]> {
    bytes(text)?.try_into().map_err(|_| anyhow::anyhow!("not a key"))
}

#[derive(Debug, thiserror::Error)]
pub enum Trouble {
    #[error("cannot reach the account service")]
    Unreachable,
    /// The device is in no account, as far as the service knows.
    #[error("this device is not signed in")]
    SignedOut,
    #[error("the account service does not know what was asked for")]
    Unknown,
    /// Another device was faster.
    #[error("another device changed it meanwhile")]
    Outdated,
    #[error("too many computers ask to be let in. Try again in 15 minutes")]
    Busy,
    #[error("the account has as many computers as it may")]
    TooMany,
    #[error("the account service did not believe this computer. Is its clock right?")]
    Clock,
    #[error("the account service cannot do this now ({0})")]
    Other(StatusCode),
}

/// A device that asks to be let in.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Asking {
    pub public_key: String,
    pub address: String,
    pub name: String,
    pub kind: String,
    pub message: String,
}

#[derive(Deserialize)]
pub struct Letter {
    /// The device that wrote it.
    pub from: String,
    pub text: String,
}

#[derive(Deserialize)]
pub struct Stored {
    /// Both are zero as long as there is no box.
    pub epoch: u64,
    pub version: u64,
    /// Left out if we have it.
    #[serde(rename = "box")]
    pub sealed: Option<String>,
    pub letter: Option<Letter>,
    pub waiting: Vec<Asking>,
}

#[derive(Serialize)]
pub struct Next {
    pub epoch: u64,
    pub version: u64,
    #[serde(rename = "box")]
    pub sealed: String,
    /// For the devices that stay, if the key is a new one.
    pub letters: BTreeMap<String, String>,
    pub removed: Vec<String>,
}

pub struct Service {
    url: String,
    client: reqwest::Client,
}

impl Service {
    pub fn new(client: reqwest::Client) -> Self {
        Self { url: url(), client }
    }

    async fn call<T: DeserializeOwned>(
        &self,
        device: &SecretKey,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, Trouble> {
        let body = body.map(|body| body.to_string()).unwrap_or_default();
        let (public, now) = (text(device.public().as_bytes()), id::now() / 1000);
        let hash = text(Sha256::digest(&body));
        let signed = format!("thinkite-request-v1\n{method}\n{path}\n{hash}\n{public}\n{now}");
        let proof = format!("Thinkite {public}.{now}.{}", text(device.sign(signed.as_bytes()).to_bytes()));
        let request = self.client.request(method, format!("{}{path}", self.url)).timeout(ANSWER);
        let request = request.header("authorization", proof).header("content-type", "application/json");
        let answer = request.body(body).send().await.map_err(|_| Trouble::Unreachable)?;
        let status = answer.status();
        let told = answer.bytes().await.map_err(|_| Trouble::Unreachable)?;
        let told: Value = serde_json::from_slice(&told).unwrap_or_default();
        match status {
            status if status.is_success() => serde_json::from_value(told).map_err(|_| Trouble::Other(status)),
            StatusCode::UNAUTHORIZED if told["error"] == "unauthenticated" => Err(Trouble::SignedOut),
            StatusCode::UNAUTHORIZED => Err(Trouble::Clock),
            StatusCode::NOT_FOUND => Err(Trouble::Unknown),
            StatusCode::CONFLICT if told["error"] == "outdated" => Err(Trouble::Outdated),
            StatusCode::CONFLICT => Err(Trouble::TooMany),
            StatusCode::TOO_MANY_REQUESTS => Err(Trouble::Busy),
            _ => Err(Trouble::Other(status)),
        }
    }

    /// `known` is the version that we have.
    pub async fn read(&self, device: &SecretKey, known: u64) -> Result<Stored, Trouble> {
        self.call(device, Method::GET, &format!("/v1/circle/box?version={known}"), None).await
    }

    pub async fn write(&self, device: &SecretKey, next: &Next) -> Result<(), Trouble> {
        self.call(device, Method::PUT, "/v1/circle/box", Some(json!(next))).await
    }

    pub async fn ask(&self, device: &SecretKey, ask: Value) -> Result<(), Trouble> {
        self.call::<Value>(device, Method::POST, "/v1/circle/ask", Some(ask)).await?;
        Ok(())
    }

    pub async fn hear(&self, device: &SecretKey) -> Result<Option<String>, Trouble> {
        let told: Value = self.call(device, Method::GET, "/v1/circle/ask", None).await?;
        Ok(told["answer"].as_str().map(str::to_owned))
    }

    pub async fn ignore(&self, device: &SecretKey, asking: &str) -> Result<(), Trouble> {
        self.call(device, Method::DELETE, &format!("/v1/circle/ask/{asking}"), None).await
    }

    pub async fn answer(&self, device: &SecretKey, asking: &Asking, answer: &[u8]) -> Result<(), Trouble> {
        let body = json!({"publicKey": asking.public_key, "message": asking.message, "answer": text(answer)});
        self.call(device, Method::POST, "/v1/circle/answer", Some(body)).await
    }

    pub async fn accept(&self, device: &SecretKey, account: &str) -> Result<(), Trouble> {
        let body = json!({"userId": account});
        self.call::<Value>(device, Method::POST, "/v1/circle/accept", Some(body)).await?;
        Ok(())
    }

    pub async fn leave(&self, device: &SecretKey) -> Result<(), Trouble> {
        self.call(device, Method::DELETE, "/v1/circle/device", None).await
    }
}
