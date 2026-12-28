//! `thinkite signup`, `login`, `logout`, `status`, `devices` and `approve`, for computers without a screen.
//!
//! To sign up, somebody signs in on a web page and allows this computer there. To log in, the user says whose account it is.
//! The devices in there show that this computer asks to be let in, and on one of them the user types the code that it shows
//! (`sharing/`). Either way it learns only which account that is: a sign-in could do everything in the account, which is
//! more than a server that others may break into should hold.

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
    address: String,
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

/// What this computer is called, if it is in no account yet.
async fn newcomer(server: &Server) -> Result<String> {
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    if status.owner.is_some() || circle(server, Method::GET, &[], None).await?.account.is_some() {
        bail!("this computer is in an account already. `thinkite logout` takes it out");
    }
    Ok(gethostname::gethostname().to_string_lossy().chars().take(100).collect())
}

/// For the first device of an account.
pub async fn sign_up(server: &Server, client: reqwest::Client) -> Result<()> {
    let name = newcomer(server).await?;
    let service = Service { url: url(), client };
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
    println!("Open this page on any device, sign in with your email address, and allow this computer:\n");
    println!("  {}\n", opened.url);
    println!("Waiting …");
    let address = circle(server, Method::GET, &[], None).await?.address;
    let user = wait_for_page(&service, &opened, &address).await?;
    println!("\n{name} is now in the account of {}.", user.email);
    settle(server, &user.id).await?;

    let who = json!({"userID": user.id, "name": name, "kind": "server"});
    let shown = circle(server, Method::PUT, &[], Some(who)).await?;
    if let Some(code) = shown.code {
        println!(
            "\nThe account has other devices already. To use its API keys here, enter the code {code} on one of them."
        );
        println!("You can also do that later: `thinkite devices` shows a code.");
    } else {
        println!("\nSign in to Thinkite on your phone or another computer next. It shows a code.");
        println!("To let it in, run `thinkite approve <code>` here.");
    }
    Ok(())
}

async fn wait_for_page(service: &Service, opened: &Opened, address: &str) -> Result<User> {
    let deadline = Instant::now() + Duration::from_secs(opened.expires_in);
    let path = format!("/v1/pairings/{}/collect", opened.code);
    while Instant::now() < deadline {
        sleep(PAUSE).await;
        // The network may be gone for a moment.
        let Ok((status, told)) = service.post(&path, &json!({"secret": opened.secret, "address": address})).await
        else {
            continue;
        };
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
    bail!("nobody allowed it in time. Run `thinkite signup` again")
}

/// For an account that has a device already.
pub async fn log_in(server: &Server, email: Option<String>) -> Result<()> {
    let name = newcomer(server).await?;
    let email = match email {
        Some(email) => email,
        None => prompt("The email address of your Thinkite account")?,
    };
    if !email.contains('@') {
        bail!("this is not an email address: {email}");
    }
    let who = json!({"name": name, "kind": "server", "email": email});
    let shown = circle(server, Method::POST, &["code"], Some(who)).await?;
    println!("\nEnter this code on a device that is in your account already:\n");
    println!("  {}\n", shown.code.unwrap_or_default());
    println!(
        "On a phone or computer, Thinkite asks for it. On a computer without a screen, run `thinkite approve <code>`."
    );
    // The service must not tell which addresses have an account, so this is for everybody.
    println!("No account yet, or no such device? Stop this and run `thinkite signup`.\n");
    println!("Waiting …");
    let account = loop {
        sleep(PAUSE).await;
        let now = circle(server, Method::GET, &[], None).await?;
        match (now.account, now.code) {
            (Some(account), _) => break account,
            (None, Some(_)) => {}
            (None, None) => {
                bail!("the code is void: it was not entered in time, or wrongly. Run `thinkite login` again")
            }
        }
    };
    println!("\n{name} is now in your account, and uses its API keys.");
    settle(server, &account).await
}

/// Lets the devices of the account reach this computer from now on.
async fn settle(server: &Server, account: &str) -> Result<()> {
    let told = server.ask(Method::PUT, &REMOTE, Some(json!({"userID": account}))).await?;
    let now: Status = serde_json::from_value(told)?;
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

/// Shows who shares the keys of the account, and a code if this computer does not yet.
pub async fn devices(server: &Server) -> Result<()> {
    let mut now = circle(server, Method::POST, &["sync"], None).await?;
    if now.account.is_none() {
        bail!("this computer is in no account. `thinkite login` or `thinkite signup` changes that");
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
        (None, _) => "off (`thinkite login` or `signup`)",
        (Some(_), true) => "on",
        (Some(_), false) => "on, but it did not start",
    };
    println!("Remote control  {remote}");
    Ok(())
}
