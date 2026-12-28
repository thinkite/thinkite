//! `thinkite login`, `logout`, `status`, `devices` and `approve`, for computers without a screen. The user says whose
//! account it is. The devices in there show that this computer asks to be let in, and on one of them the user types the code
//! that it shows (`sharing/`). If there is none, somebody allows it on a
//! web page, where they sign in. It learns only which account that was: a sign-in could do everything in the account, which
//! is more than a server that others may break into should hold.

use std::io::{IsTerminal as _, Write as _, stdin, stdout};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use super::{Purpose, Status};
use crate::autostart;
use crate::service::Server;
use crate::sharing::{ANSWER, url};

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

#[derive(Deserialize)]
struct User {
    id: String,
    email: String,
}

/// The way to remote control in the server.
const REMOTE: [&str; 2] = ["experimental", "remote"];
/// And to the devices that share keys.
const CIRCLE: [&str; 2] = ["experimental", "circle"];

/// What it says about them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Circle {
    state: String,
    #[serde(rename = "accountID")]
    account: Option<String>,
    public_key: String,
    code: Option<String>,
    members: Vec<Device>,
    waiting: Vec<Device>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    public_key: String,
    name: String,
}

async fn circle(server: &Server, method: Method, rest: &[&str], body: Option<Value>) -> Result<Circle> {
    Ok(serde_json::from_value(server.ask(method, &[&CIRCLE[..], rest].concat(), body).await?)?)
}

/// Asks whoever sits at the terminal.
fn prompt(question: &str) -> Result<String> {
    if !stdin().is_terminal() {
        bail!("nobody is there to answer: {question}");
    }
    print!("{question}: ");
    stdout().flush()?;
    let mut line = String::new();
    stdin().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

async fn proof(server: &Server, purpose: Purpose) -> Result<Value> {
    server.ask(Method::POST, &[&REMOTE[..], &["proof"]].concat(), Some(json!({"purpose": purpose}))).await
}

pub async fn log_in(server: &Server, client: reqwest::Client, email: Option<String>) -> Result<()> {
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    if status.owner.is_some() || circle(server, Method::GET, &[], None).await?.account.is_some() {
        bail!("this computer is in an account already. `thinkite logout` takes it out");
    }
    let email = match email {
        Some(email) => email,
        None => prompt("The email address of your Thinkite account")?,
    };
    if !email.contains('@') {
        bail!("this is not an email address: {email}");
    }
    let service = Service { url: url(), client };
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
    let who = json!({"name": name, "kind": "server", "email": email});
    match circle(server, Method::POST, &["code"], Some(who)).await {
        Ok(shown) => {
            println!("\nOpen Thinkite on a device that is in your account already. It asks for this code:\n");
            println!("  {}\n", shown.code.unwrap_or_default());
            println!("No other device yet, or it does not ask? Open this page and sign in:\n");
        }
        // Somebody may ask in the user's name all the time. The page works all the same.
        Err(error) => println!("\nYour other devices cannot let it in now: {error}.\nOpen this page and sign in:\n"),
    }
    println!("  {}\n", opened.url);
    println!("Waiting …");
    let entrance = wait(server, &service, &opened).await?;
    let (Entrance::Code { account } | Entrance::Page(User { id: account, .. })) = &entrance;
    let told = server.ask(Method::PUT, &REMOTE, Some(json!({"userID": account}))).await?;
    let now: Status = serde_json::from_value(told)?;
    match &entrance {
        Entrance::Code { .. } => println!("\n{name} is now in your account, and uses its API keys."),
        Entrance::Page(user) => println!("\n{name} is now in the account of {}.", user.email),
    }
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
    if let Entrance::Page(user) = entrance {
        let who = json!({"userID": user.id, "name": name, "kind": "server"});
        let shown = circle(server, Method::PUT, &[], Some(who)).await?;
        if let Some(code) = shown.code {
            println!("\nTo use the API keys of your account here, enter the code {code} on a device that has them.");
            println!("You can also do that later: `thinkite devices` shows a code.");
        }
    }
    Ok(())
}

/// How somebody let this computer in.
enum Entrance {
    Code { account: String },
    Page(User),
}

async fn wait(server: &Server, service: &Service, opened: &Opened) -> Result<Entrance> {
    let deadline = Instant::now() + Duration::from_secs(opened.expires_in);
    let path = format!("/v1/pairings/{}/collect", opened.code);
    while Instant::now() < deadline {
        sleep(PAUSE).await;
        if let Some(account) = circle(server, Method::GET, &[], None).await?.account {
            return Ok(Entrance::Code { account });
        }
        // The network may be gone for a moment.
        let Ok((status, told)) = service.post(&path, &json!({"secret": opened.secret})).await else { continue };
        match status {
            StatusCode::OK => {
                if let Answer::Allowed { user } = serde_json::from_value(told)? {
                    return Ok(Entrance::Page(user));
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

/// Shows who shares the keys of the account, and a code if this computer does not yet.
pub async fn devices(server: &Server) -> Result<()> {
    let mut now = circle(server, Method::POST, &["sync"], None).await?;
    if now.account.is_none() {
        bail!("this computer is in no account. `thinkite login` changes that");
    }
    if now.state != "in" && now.code.is_none() {
        now = circle(server, Method::POST, &["code"], Some(json!({}))).await?;
    }
    if let Some(code) = &now.code {
        println!("This computer does not have the API keys of your account yet.");
        println!("Enter the code {code} on a device that has them. It is good for 15 minutes.");
    }
    if !now.members.is_empty() {
        println!("These devices share the API keys of your account:\n");
    }
    for device in &now.members {
        println!("  {}{}", device.name, if device.public_key == now.public_key { " (this computer)" } else { "" });
    }
    for device in &now.waiting {
        println!("\n{} asks to be let in. `thinkite approve <code>` does that, with the code it shows.", device.name);
    }
    Ok(())
}

pub async fn approve(server: &Server, code: &str) -> Result<()> {
    let waiting = circle(server, Method::POST, &["sync"], None).await?.waiting;
    let device = match &waiting[..] {
        [] => bail!("no device asks to be let into your account"),
        [only] => only,
        several => {
            println!("Several devices ask to be let in:\n");
            for (number, device) in (1..).zip(several) {
                println!("  {number}  {}", device.name);
            }
            let chosen = prompt("\nThe number of the one that shows this code")?;
            let chosen = chosen.parse::<usize>().ok().and_then(|number| several.get(number.checked_sub(1)?));
            chosen.context("there is no such device")?
        }
    };
    let body = json!({"code": code, "publicKey": device.public_key});
    let member = server.ask(Method::POST, &[&CIRCLE[..], &["approve"]].concat(), Some(body)).await?;
    let member: Device = serde_json::from_value(member)?;
    println!("{} now has the API keys of your account, and may control your computers.", member.name);
    Ok(())
}

pub async fn log_out(server: &Server, client: reqwest::Client) -> Result<()> {
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    // First, so that nobody gets in from here on, whatever the network does.
    server.ask(Method::DELETE, &REMOTE, None).await?;
    circle(server, Method::DELETE, &[], None).await?;
    if let Err(error) = autostart::disable() {
        println!("Thinkite still starts together with this computer: {error:#}.");
    }
    if status.owner.is_none() {
        println!("Remote control was off already.");
    }
    let service = Service { url: url(), client };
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
