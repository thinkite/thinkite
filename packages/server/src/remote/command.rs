//! `thinkite login`, `logout` and `status`, for computers without a screen. Somebody allows this computer on a web page,
//! where they sign in. It learns only which account that was: a sign-in could reach every computer of the account, which
//! is more than a server that others may break into should hold.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use super::{Purpose, Status};
use crate::autostart;
use crate::paths::setting;
use crate::service::Server;

const SERVICE: &str = "https://account.thinkite.dev";
/// How often to ask whether somebody has allowed it.
const PAUSE: Duration = Duration::from_secs(3);
/// The service sleeps when nobody needs it, and takes a moment to wake up.
const ANSWER: Duration = Duration::from_secs(20);

fn service() -> String {
    setting("ACCOUNT_URL").map_or_else(|| SERVICE.to_owned(), |url| url.trim_end_matches('/').to_owned())
}

struct Service {
    url: String,
    client: reqwest::Client,
}

impl Service {
    /// The answer, whatever it says. It has a status that the caller may understand.
    async fn post(&self, path: &str, body: &Value) -> Result<(StatusCode, Value)> {
        let request = self.client.post(format!("{}{path}", self.url)).json(body).timeout(ANSWER);
        let answer = request.send().await.with_context(|| format!("cannot reach {}", self.url))?;
        let status = answer.status();
        Ok((status, serde_json::from_slice(&answer.bytes().await?).unwrap_or_default()))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Opened {
    code: String,
    secret: String,
    /// Where to allow it.
    url: String,
    expires_in: u64,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Answer {
    Waiting,
    Allowed { user: User },
}

#[derive(Deserialize)]
struct User {
    id: String,
    email: String,
}

/// The way to remote control in the server.
const REMOTE: [&str; 2] = ["experimental", "remote"];

async fn proof(server: &Server, purpose: Purpose) -> Result<Value> {
    server.ask(Method::POST, &[&REMOTE[..], &["proof"]].concat(), Some(json!({"purpose": purpose}))).await
}

pub async fn log_in(server: &Server, client: reqwest::Client) -> Result<()> {
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    if status.owner.is_some() {
        bail!("this computer is in an account already. `thinkite logout` takes it out");
    }
    let service = Service { url: service(), client };
    let name: String = gethostname::gethostname().to_string_lossy().chars().take(100).collect();
    let mut ask = proof(server, Purpose::Pairing).await?;
    ask["name"] = name.as_str().into();
    ask["kind"] = "server".into();
    let (status, told) = service.post("/v1/pairings", &ask).await?;
    if told["error"] == "invalid_proof" {
        bail!("the account service did not believe this computer. Is its clock right?");
    }
    if !status.is_success() {
        bail!("the account service cannot do this now ({status}). Try again later");
    }
    let opened: Opened = serde_json::from_value(told).context("the account service gave a strange answer")?;

    println!("To add this computer to your account, open this page on any device:\n");
    println!("  {}\n", opened.url);
    println!("It shows the code {}. Waiting …", opened.code);
    let user = wait(&service, &opened).await?;
    let told = server.ask(Method::PUT, &REMOTE, Some(json!({"userID": user.id}))).await?;
    let now: Status = serde_json::from_value(told)?;
    println!("\n{name} is now in the account of {}.", user.email);
    if now.listening {
        println!("Your other devices can reach it in Thinkite.");
    } else {
        println!("But remote control did not start. `thinkite stop` and `thinkite start` try it again.");
    }
    match autostart::enable() {
        Ok(true) => println!("Thinkite starts together with this computer."),
        Ok(false) => {}
        Err(error) => println!("Thinkite does not start together with this computer: {error:#}."),
    }
    Ok(())
}

async fn wait(service: &Service, opened: &Opened) -> Result<User> {
    let deadline = Instant::now() + Duration::from_secs(opened.expires_in);
    let path = format!("/v1/pairings/{}/collect", opened.code);
    while Instant::now() < deadline {
        sleep(PAUSE).await;
        // The network may be gone for a moment.
        let Ok((status, told)) = service.post(&path, &json!({"secret": opened.secret})).await else { continue };
        match status {
            StatusCode::OK => {
                if let Answer::Allowed { user } = serde_json::from_value(told)? {
                    return Ok(user);
                }
            }
            StatusCode::NOT_FOUND => bail!("it was not allowed"),
            StatusCode::CONFLICT => {
                bail!("the account has as many computers as it may. Remove one in Thinkite and try again")
            }
            _ => {}
        }
    }
    bail!("nobody allowed it in time. Run `thinkite login` again")
}

pub async fn log_out(server: &Server, client: reqwest::Client) -> Result<()> {
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    // First, so that nobody gets in from here on, whatever the network does.
    server.ask(Method::DELETE, &REMOTE, None).await?;
    if let Err(error) = autostart::disable() {
        println!("Thinkite still starts together with this computer: {error:#}.");
    }
    if status.owner.is_none() {
        println!("Remote control was off already.");
    }
    let service = Service { url: service(), client };
    let proof = proof(server, Purpose::Leave).await?;
    match service.post("/v1/computers/leave", &proof).await {
        Ok((status, _)) if status.is_success() => println!("This computer is in no account any more."),
        _ => println!(
            "No device can reach this computer any more, but it may still be on the list in Thinkite, because {} did \
             not answer. Remove it there, or run `thinkite logout` again.",
            service.url
        ),
    }
    Ok(())
}

pub async fn status(server: Option<Server>) -> Result<()> {
    let Some(server) = server else {
        println!("Server          not running (`thinkite start`)");
        return Ok(());
    };
    println!("Server          running, version {}", server.version());
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    let remote = match (&status.owner, status.listening) {
        (None, _) => "off (`thinkite login`)",
        (Some(_), true) => "on",
        (Some(_), false) => "on, but it did not start",
    };
    println!("Remote control  {remote}");
    Ok(())
}
