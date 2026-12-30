//! The account service. A person asks it with the session that they got for it. A computer in an account has none: it signs
//! every request with its key.

use std::time::Duration;

use iroh::SecretKey;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Method, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{key, text};
use crate::error::Error;
use crate::id;
use crate::paths::{VERSION, setting};

const URL: &str = "https://account.thinkite.dev";
/// The service sleeps when nobody needs it, and takes a moment to wake up.
pub const ANSWER: Duration = Duration::from_secs(20);

pub fn url() -> String {
    setting("ACCOUNT_URL").map_or_else(|| URL.to_owned(), |url| url.trim_end_matches('/').to_owned())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub email: String,
}

/// Where the account is signed in.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// The public key of a computer, or the ID of a session.
    id: String,
    pub name: Option<String>,
    platform: Option<String>,
    created_at: String,
    pub current: bool,
    /// Whether this computer can reach it.
    #[serde(default)]
    is_computer: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum Trouble {
    #[error("Couldn't reach the account service. Check your connection and try again.")]
    Unreachable,
    /// The computer is in no account, as far as the service knows.
    #[error("this computer is in no account")]
    SignedOut,
    #[error("too many codes were sent. Try again in an hour")]
    TooManyMails,
    #[error("this is no computer of your account")]
    UnknownComputer,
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

impl From<Trouble> for Error {
    fn from(trouble: Trouble) -> Self {
        let kind = match trouble {
            Trouble::SignedOut => "signed_out",
            Trouble::UnknownComputer => "unknown_computer",
            Trouble::TooManyMails => "too_many_mails",
            Trouble::TooMany => "too_many_computers",
            Trouble::TooOften => "rate_limited",
            Trouble::NoAddress => "invalid_email",
            Trouble::WrongCode => "invalid_code",
            Trouble::OldCode => "code_expired",
            Trouble::TooManyCodes => "too_many_attempts",
            Trouble::Clock => "clock",
            Trouble::Unreachable | Trouble::Other(_) => {
                return Self::Unavailable { message: trouble.to_string(), service: "account" };
            }
        };
        Self::Invalid { message: trouble.to_string(), kind: Some(kind), field: None }
    }
}

pub struct Service {
    url: String,
    client: reqwest::Client,
}

impl Service {
    pub fn new(client: reqwest::Client) -> Self {
        Self { url: url(), client }
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let request = self.client.request(method, format!("{}{path}", self.url)).timeout(ANSWER);
        request.header("content-type", "application/json")
    }

    /// The session, if this made one, and the answer.
    async fn send(request: RequestBuilder) -> Result<(Option<String>, Value), Trouble> {
        let answer = request.send().await.map_err(|_| Trouble::Unreachable)?;
        let status = answer.status();
        let session = answer.headers().get("set-auth-token").and_then(|token| Some(token.to_str().ok()?.to_owned()));
        let told = answer.bytes().await.map_err(|_| Trouble::Unreachable)?;
        let told: Value = serde_json::from_slice(&told).unwrap_or_default();
        if status.is_success() {
            return Ok((session, told));
        }
        // The first for our own routes, the second for those to sign in with.
        Err(match told["error"].as_str().or(told["code"].as_str()) {
            Some("unauthenticated") => Trouble::SignedOut,
            Some("invalid_proof") => Trouble::Clock,
            Some("unknown_computer") => Trouble::UnknownComputer,
            Some("too_many_computers") => Trouble::TooMany,
            Some("INVALID_OTP") => Trouble::WrongCode,
            Some("OTP_EXPIRED") => Trouble::OldCode,
            Some("TOO_MANY_ATTEMPTS") => Trouble::TooManyCodes,
            Some("TOO_MANY_MAILS") => Trouble::TooManyMails,
            Some("INVALID_EMAIL" | "VALIDATION_ERROR") => Trouble::NoAddress,
            _ if status == StatusCode::TOO_MANY_REQUESTS => Trouble::TooOften,
            _ => Trouble::Other(status),
        })
    }

    pub async fn mail_code(&self, email: &str) -> Result<(), Trouble> {
        let body = json!({"email": email, "type": "sign-in"});
        let request = self.request(Method::POST, "/api/auth/email-otp/send-verification-otp");
        Self::send(request.body(body.to_string())).await?;
        Ok(())
    }

    /// The session, and who it is for. The user's other devices are told the name.
    pub async fn check_code(&self, email: &str, code: &str, name: &str) -> Result<(String, User), Trouble> {
        self.session("email-otp", json!({"email": email, "otp": code}), name).await
    }

    /// The same for what the browser brought back.
    pub async fn check_browser(&self, code: &str, secret: &str, name: &str) -> Result<(String, User), Trouble> {
        self.session("browser", json!({"code": code, "secret": secret}), name).await
    }

    async fn session(&self, way: &str, body: Value, name: &str) -> Result<(String, User), Trouble> {
        let agent = format!("Thinkite/{VERSION} (macOS; {})", utf8_percent_encode(name, NON_ALPHANUMERIC));
        let request = self.request(Method::POST, &format!("/api/auth/sign-in/{way}")).header("user-agent", agent);
        let (session, told) = Self::send(request.body(body.to_string())).await?;
        let user = serde_json::from_value(told["user"].clone()).ok();
        session.zip(user).ok_or(Trouble::Other(StatusCode::OK))
    }

    /// Puts the computer into the account of the session.
    pub async fn enter(&self, session: &str, computer: &SecretKey, entry: &Value) -> Result<(), Trouble> {
        let path = format!("/v1/computers/{}", text(computer.public().as_bytes()));
        Self::send(self.request(Method::PUT, &path).bearer_auth(session).body(entry.to_string())).await?;
        Ok(())
    }

    pub async fn end(&self, session: &str) -> Result<(), Trouble> {
        Self::send(self.request(Method::POST, "/api/auth/sign-out").bearer_auth(session).body("{}")).await?;
        Ok(())
    }

    /// What the computer asks for itself.
    async fn ask(&self, computer: &SecretKey, method: Method, path: &str, body: String) -> Result<Value, Trouble> {
        let (public, now) = (text(computer.public().as_bytes()), id::now() / 1000);
        let hash = text(Sha256::digest(&body));
        let signed = format!("thinkite-request-v1\n{method}\n{path}\n{hash}\n{public}\n{now}");
        let proof = format!("Thinkite {public}.{now}.{}", text(computer.sign(signed.as_bytes()).to_bytes()));
        let request = self.request(method, path).header("authorization", proof);
        Ok(Self::send(request.body(body)).await?.1)
    }

    pub async fn devices(&self, computer: &SecretKey) -> Result<Vec<Device>, Trouble> {
        let mut told = self.ask(computer, Method::GET, "/v1/devices", String::new()).await?;
        let mut devices: Vec<Device> =
            serde_json::from_value(told["devices"].take()).map_err(|_| Trouble::Other(StatusCode::OK))?;
        for device in &mut devices {
            device.is_computer = key(&device.id).is_some();
        }
        Ok(devices)
    }

    /// Signs a device out.
    pub async fn remove(&self, computer: &SecretKey, device: &str) -> Result<(), Trouble> {
        let device = utf8_percent_encode(device, NON_ALPHANUMERIC);
        self.ask(computer, Method::DELETE, &format!("/v1/devices/{device}"), String::new()).await?;
        Ok(())
    }

    /// Lets the computer in at another one, for a while.
    pub async fn credential(&self, computer: &SecretKey, host: &str) -> Result<String, Trouble> {
        let body = json!({"client": text(computer.public().as_bytes()), "host": host});
        let told = self.ask(computer, Method::POST, "/v1/credentials", body.to_string()).await?;
        told["credential"].as_str().map(str::to_owned).ok_or(Trouble::Other(StatusCode::OK))
    }

    /// Where Apple reaches the app on this computer.
    pub async fn set_push_address(&self, computer: &SecretKey, address: &Value) -> Result<(), Trouble> {
        self.ask(computer, Method::PUT, "/v1/push", address.to_string()).await?;
        Ok(())
    }

    pub async fn leave(&self, proof: &Value) -> Result<(), Trouble> {
        Self::send(self.request(Method::POST, "/v1/computers/leave").body(proof.to_string())).await?;
        Ok(())
    }
}
