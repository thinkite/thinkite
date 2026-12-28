//! The account service, mostly asked by this computer for itself: it signs every such request with its key.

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

use super::login::{Device, User};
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
    #[error("Couldn't reach the account service. Check your connection and try again.")]
    Unreachable,
    /// The device is in no account, as far as the service knows.
    #[error("this device is not signed in")]
    SignedOut,
    #[error("the account service does not know what was asked for")]
    Unknown,
    /// Another device was faster.
    #[error("another device changed it meanwhile")]
    Outdated,
    /// Only a device with the key of the box may do it.
    #[error("another device has to let this one in first")]
    NotLetIn,
    #[error("too many codes were sent. Try again in an hour")]
    TooManyMails,
    #[error("the account has as many computers as it may")]
    TooMany,
    #[error("too many tries. Wait a minute")]
    TooOften,
    #[error("that is no email address")]
    NoAddress,
    #[error("this is not the code from the email")]
    WrongCode,
    #[error("this code is too old. Ask for a new one")]
    OldCode,
    #[error("too many wrong codes. Ask for a new one")]
    TooManyCodes,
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
#[serde(rename_all = "camelCase")]
pub struct Letter {
    /// The device that wrote it.
    pub from: String,
    pub text: String,
    /// Who that is, in case we do not know it: where it gets letters, and what the one that let it in signed.
    pub address: Option<String>,
    pub vouched_by: Option<String>,
    pub voucher: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    /// Both are zero as long as there is no box.
    pub epoch: u64,
    pub version: u64,
    /// Left out if we have it.
    #[serde(rename = "box")]
    pub sealed: Option<String>,
    pub letter: Option<Letter>,
    /// None as long as we have no pass.
    pub waiting: Vec<Asking>,
    /// Whether the account's devices can reach this one.
    pub is_listed: bool,
}

/// Why a device may store the next box.
#[derive(Clone, Copy)]
pub enum Right<'a> {
    /// There is no box yet.
    First,
    /// It has the key of the last one (`Key::pass`).
    Pass(&'a str),
    /// It starts over, with the code that the user got by email.
    Mailed(&'a str),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Next {
    pub epoch: u64,
    pub version: u64,
    /// What the service checks passes against from now on.
    pub pass_hash: String,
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

    /// What a person asks, with the session that they got for it.
    async fn call_for(
        &self,
        session: Option<&str>,
        method: Method,
        path: &str,
        body: &Value,
    ) -> Result<(Option<String>, Value), Trouble> {
        let request = self.client.request(method, format!("{}{path}", self.url)).timeout(ANSWER).json(body);
        let request = match session {
            Some(session) => request.bearer_auth(session),
            None => request,
        };
        let answer = request.send().await.map_err(|_| Trouble::Unreachable)?;
        let status = answer.status();
        let session = answer.headers().get("set-auth-token").and_then(|token| Some(token.to_str().ok()?.to_owned()));
        let told = answer.bytes().await.map_err(|_| Trouble::Unreachable)?;
        let told: Value = serde_json::from_slice(&told).unwrap_or_default();
        match status {
            status if status.is_success() => Ok((session, told)),
            StatusCode::TOO_MANY_REQUESTS if told["code"] == "TOO_MANY_MAILS" => Err(Trouble::TooManyMails),
            StatusCode::TOO_MANY_REQUESTS => Err(Trouble::TooOften),
            StatusCode::UNAUTHORIZED if told["error"] == "unauthenticated" => Err(Trouble::SignedOut),
            _ if told["error"] == "invalid_proof" => Err(Trouble::Clock),
            _ => Err(match told["code"].as_str() {
                Some("INVALID_OTP") => Trouble::WrongCode,
                Some("OTP_EXPIRED") => Trouble::OldCode,
                Some("TOO_MANY_ATTEMPTS") => Trouble::TooManyCodes,
                Some("INVALID_EMAIL" | "VALIDATION_ERROR") => Trouble::NoAddress,
                _ => Trouble::Other(status),
            }),
        }
    }

    pub async fn mail_code(&self, email: &str) -> Result<(), Trouble> {
        let body = json!({"email": email, "type": "sign-in"});
        self.call_for(None, Method::POST, "/api/auth/email-otp/send-verification-otp", &body).await?;
        Ok(())
    }

    /// The session, and who it is for.
    pub async fn check_code(&self, email: &str, code: &str) -> Result<(String, User), Trouble> {
        let body = json!({"email": email, "otp": code});
        let (session, told) = self.call_for(None, Method::POST, "/api/auth/sign-in/email-otp", &body).await?;
        let user = serde_json::from_value(told["user"].clone()).ok();
        session.zip(user).ok_or(Trouble::Other(StatusCode::OK))
    }

    /// Puts the device into the account of the session.
    pub async fn enter(&self, session: &str, device: &SecretKey, entry: &Value) -> Result<(), Trouble> {
        let path = format!("/v1/devices/{}", text(device.public().as_bytes()));
        self.call_for(Some(session), Method::PUT, &path, entry).await?;
        Ok(())
    }

    pub async fn end(&self, session: &str) -> Result<(), Trouble> {
        self.call_for(Some(session), Method::POST, "/api/auth/sign-out", &json!({})).await?;
        Ok(())
    }

    async fn call<T: DeserializeOwned>(
        &self,
        device: &SecretKey,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T, Trouble> {
        self.call_with("", device, method, path, body).await
    }

    /// With a pass, if it is not empty.
    async fn call_with<T: DeserializeOwned>(
        &self,
        pass: &str,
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
        let request = if pass.is_empty() { request } else { request.header("x-thinkite-pass", pass) };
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
            StatusCode::FORBIDDEN => Err(Trouble::NotLetIn),
            StatusCode::TOO_MANY_REQUESTS => Err(Trouble::TooManyMails),
            _ if told["error"] == "wrong_code" => Err(Trouble::WrongCode),
            _ if told["error"] == "code_expired" => Err(Trouble::OldCode),
            _ if told["error"] == "too_many_attempts" => Err(Trouble::TooManyCodes),
            _ => Err(Trouble::Other(status)),
        }
    }

    /// `known` is the version that we have.
    pub async fn read(&self, device: &SecretKey, pass: &str, known: u64) -> Result<Stored, Trouble> {
        self.call_with(pass, device, Method::GET, &format!("/v1/circle/box?version={known}"), None).await
    }

    pub async fn write(&self, device: &SecretKey, next: &Next, right: Right<'_>) -> Result<(), Trouble> {
        let mut body = json!(next);
        let pass = match right {
            Right::First => "",
            Right::Pass(pass) => pass,
            Right::Mailed(code) => {
                body["code"] = code.into();
                ""
            }
        };
        self.call_with(pass, device, Method::PUT, "/v1/circle/box", Some(body)).await
    }

    /// Sends the user the code that it takes to start over.
    pub async fn mail_start_over(&self, device: &SecretKey) -> Result<(), Trouble> {
        self.call::<Value>(device, Method::POST, "/v1/circle/start-over", Some(json!({}))).await?;
        Ok(())
    }

    pub async fn ask(&self, device: &SecretKey, ask: Value) -> Result<(), Trouble> {
        self.call::<Value>(device, Method::POST, "/v1/circle/ask", Some(ask)).await?;
        Ok(())
    }

    pub async fn hear(&self, device: &SecretKey) -> Result<Option<String>, Trouble> {
        let told: Value = self.call(device, Method::GET, "/v1/circle/ask", None).await?;
        Ok(told["answer"].as_str().map(str::to_owned))
    }

    /// Signs out a device that does not have the key. `other` is as in `devices`.
    pub async fn turn_out(&self, device: &SecretKey, pass: &str, other: &str) -> Result<(), Trouble> {
        self.call_with(pass, device, Method::DELETE, &format!("/v1/devices/{other}"), None).await
    }

    pub async fn devices(&self, device: &SecretKey, pass: &str) -> Result<Vec<Device>, Trouble> {
        let mut told: Value = self.call_with(pass, device, Method::GET, "/v1/devices", None).await?;
        serde_json::from_value(told["devices"].take()).map_err(|_| Trouble::Other(StatusCode::OK))
    }

    /// Puts this computer among those that the account's devices can reach.
    pub async fn list(&self, device: &SecretKey, pass: &str, entry: &Value) -> Result<(), Trouble> {
        let path = format!("/v1/computers/{}", text(device.public().as_bytes()));
        self.call_with::<Value>(pass, device, Method::PUT, &path, Some(entry.clone())).await?;
        Ok(())
    }

    pub async fn unlist(&self, device: &SecretKey, pass: &str) -> Result<(), Trouble> {
        let path = format!("/v1/computers/{}", text(device.public().as_bytes()));
        self.call_with(pass, device, Method::DELETE, &path, None).await
    }

    pub async fn answer(
        &self,
        device: &SecretKey,
        pass: &str,
        asking: &Asking,
        answer: &[u8],
        voucher: &str,
    ) -> Result<(), Trouble> {
        let Asking { public_key, message, .. } = asking;
        let body = json!({"publicKey": public_key, "message": message, "answer": text(answer), "voucher": voucher});
        self.call_with(pass, device, Method::POST, "/v1/circle/answer", Some(body)).await
    }

    pub async fn leave(&self, device: &SecretKey) -> Result<(), Trouble> {
        self.call(device, Method::DELETE, "/v1/circle/device", None).await
    }
}
