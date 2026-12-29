//! `thinkite login`, `logout`, `status` and `devices`, for computers without a screen. Somebody signs in on a web page and
//! allows this computer there. It learns only which account that was: a sign-in could reach every computer of the account,
//! which is more than a server that others may break into should hold.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use super::service::{ANSWER, Device, User, url};
use crate::autostart;
use crate::computer;
use crate::service::Server;

/// How often to ask whether somebody has allowed it.
const PAUSE: Duration = Duration::from_secs(2);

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

/// The way to remote control in the server.
const REMOTE: [&str; 2] = ["experimental", "remote"];

/// What it says about the account.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Now {
    email: Option<String>,
    #[serde(rename = "accountID")]
    account: Option<String>,
    listening: bool,
    is_leaving: bool,
}

async fn remote(server: &Server, method: Method, body: Option<Value>) -> Result<Now> {
    Ok(serde_json::from_value(server.ask(method, &REMOTE, body).await?)?)
}

/// Tells whether the server starts together with the computer from now on.
pub async fn log_in(server: &Server, client: reqwest::Client) -> Result<bool> {
    if remote(server, Method::GET, None).await?.account.is_some() {
        bail!("this computer is in an account already. To use another one, run `thinkite logout` first");
    }
    let service = Service { url: url(), client };
    let name = computer::name().await;
    let mut ask = server.ask(Method::POST, &[&REMOTE[..], &["proof"]].concat(), None).await?;
    ask["name"] = name.as_str().into();
    ask["kind"] = computer::kind().await.into();
    let (status, told) = service.post("/v1/pairings", &ask).await?;
    if told["error"] == "invalid_proof" {
        bail!("the account service did not believe this computer. Is its clock right?");
    }
    if !status.is_success() {
        bail!("the account service cannot do this now ({status}). Try again later");
    }
    let opened: Opened = serde_json::from_value(told).context("the account service gave a strange answer")?;
    println!("Open this page on any device, sign in with your email address, and allow this computer:\n");
    println!("  {}\n", opened.url);
    println!("Waiting …");
    let user = wait(&service, &opened).await?;
    println!("\n{name} is now in the account of {}.", user.email);
    let who = json!({"userID": user.id, "email": user.email});
    if remote(server, Method::PUT, Some(who)).await?.listening {
        println!("Your other devices can reach it in Thinkite.");
    } else {
        println!("But remote control did not start. `thinkite stop` and `thinkite start` try it again.");
    }
    let starts = autostart::enable();
    match &starts {
        Ok(true) => println!("Thinkite starts together with this computer."),
        Ok(false) => {}
        Err(error) => println!("Thinkite does not start together with this computer: {error:#}."),
    }
    Ok(starts.unwrap_or(false))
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

pub async fn log_out(server: &Server) -> Result<()> {
    let now = remote(server, Method::DELETE, None).await?;
    if let Err(error) = autostart::disable() {
        println!("Thinkite still starts together with this computer: {error:#}.");
    }
    if now.is_leaving {
        println!(
            "No device can reach this computer any more, but it may still be on the list in Thinkite, because {} did \
             not answer. It hears of it later.",
            url()
        );
    } else {
        println!("This computer is in no account any more.");
    }
    Ok(())
}

pub async fn devices(server: &Server) -> Result<()> {
    let devices = server.ask(Method::GET, &[&REMOTE[..], &["device"]].concat(), None).await?;
    for Device { name, current, .. } in serde_json::from_value::<Vec<_>>(devices)? {
        let name = name.unwrap_or_else(|| "Web browser".to_owned());
        println!("{name}{}", if current { " (this computer)" } else { "" });
    }
    Ok(())
}

pub async fn status(server: Option<Server>) -> Result<()> {
    let Some(server) = server else {
        println!("Server          not running (`thinkite start`)");
        return Ok(());
    };
    println!("Server          running, version {}", server.version());
    let now = remote(&server, Method::GET, None).await?;
    let account = if now.account.is_none() { "none (`thinkite login`)" } else { "signed in" };
    println!("Account         {}", now.email.as_deref().unwrap_or(account));
    let remote = match (&now.account, now.listening) {
        (None, _) => "off (`thinkite login`)",
        (Some(_), true) => "on",
        (Some(_), false) => "on, but it did not start",
    };
    println!("Remote control  {remote}");
    Ok(())
}
