//! `thinkite login`, `logout`, `status`, `devices` and `approve`, for computers without a screen.
//!
//! Somebody signs in on a web page and allows this computer there. If the account has other devices, the user then types on
//! one of them the code that this computer shows (`sharing/`), and it gets the API keys. The page shows it as well: it is behind the `#` of the link, which
//! browsers do not send to anybody. The computer learns only which account it is in: a sign-in could do everything in the account, which is more than a server
//! that others may break into should hold.

use std::io::{IsTerminal as _, Write as _, stdin, stdout};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use circle::Newcomer;
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use super::Status;
use crate::autostart;
use crate::computer;
use crate::service::Server;
use crate::sharing::{ANSWER, User, url};

/// How often to ask whether somebody has allowed it.
const PAUSE: Duration = Duration::from_secs(2);

/// How often to ask the account service again if it does not answer.
const TRIES: usize = 30;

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
/// And to the devices that share keys.
const CIRCLE: [&str; 2] = ["experimental", "circle"];

/// What it says about them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Circle {
    state: String,
    #[serde(rename = "accountID")]
    account: Option<String>,
    email: Option<String>,
    public_key: String,
    address: String,
    code: Option<String>,
    members: Vec<Device>,
    waiting: Vec<Device>,
    epochs: Value,
    is_leaving: bool,
    offers: Vec<Offer>,
}

/// A provider of this computer that the account does not have, or not the same.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Offer {
    id: String,
    name: String,
    url: Option<String>,
    is_update: bool,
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

/// Asks which providers of this computer move into the account.
async fn offer(server: &Server, offers: &[Offer]) -> Result<()> {
    if offers.is_empty() {
        return Ok(());
    }
    if !stdin().is_terminal() {
        println!("\nThis computer has model providers that are not in your account, so they are not used now.");
        println!("Run `thinkite login` in a terminal to choose which of them move there.");
        return Ok(());
    }
    println!("\nMove these model providers to your account?");
    println!("All your devices can use them. Those you leave out work again when you sign out.\n");
    for (number, offer) in (1..).zip(offers) {
        let url = offer.url.as_ref().map(|url| format!(", {url}")).unwrap_or_default();
        let update = if offer.is_update { " (replaces the one in your account)" } else { "" };
        println!("  {number}  {}{url}{update}", offer.name);
    }
    let usual = (1..).zip(offers).filter(|(_, offer)| !offer.is_update);
    let usual = usual.map(|(number, _)| number.to_string()).collect::<Vec<_>>().join(" ");
    let usual = if usual.is_empty() { "none".to_owned() } else { usual };
    println!();
    let chosen = loop {
        let line = prompt(&format!("Numbers with spaces between them, or `none` [{usual}]"))?;
        match pick(if line.is_empty() { &usual } else { &line }, offers) {
            Some(chosen) => break chosen,
            None => println!("Only the numbers above, or `none`."),
        }
    };
    server.ask(Method::POST, &[&CIRCLE[..], &["provider"]].concat(), Some(json!({"providers": chosen}))).await?;
    match chosen.len() {
        0 => println!("They work again when you sign out."),
        1 => println!("Your account has it now."),
        count => println!("Your account has these {count} now."),
    }
    Ok(())
}

fn pick<'a>(line: &str, offers: &'a [Offer]) -> Option<Vec<&'a str>> {
    if line == "none" {
        return Some(vec![]);
    }
    let numbers = line.split([' ', ',']).filter(|part| !part.is_empty());
    let one = |number: &str| Some(offers.get(number.parse::<usize>().ok()?.checked_sub(1)?)?.id.as_str());
    numbers.map(one).collect()
}

pub async fn log_in(server: &Server, client: reqwest::Client) -> Result<()> {
    let name = computer::name().await;
    let mut now = circle(server, Method::GET, &[], None).await?;
    if now.account.is_some() && now.state != "in" {
        // The last time nobody entered the code.
        if now.code.is_none() {
            now = circle(server, Method::POST, &["code"], None).await?;
        }
        return wait_for_code(server, &name, &now.code.unwrap_or_default()).await;
    }
    if now.account.is_some() {
        offer(server, &now.offers).await?;
        let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
        if status.owner.is_none() {
            server.ask(Method::PUT, &REMOTE, None).await?;
            println!("This computer is in your account already. Your other devices can reach it again.");
            return Ok(());
        }
        if !now.offers.is_empty() {
            return Ok(());
        }
        bail!("this computer is in your account already. To use another one, run `thinkite logout` first");
    }
    if now.is_leaving {
        // Or the service would hear of it only after this computer is back.
        now = circle(server, Method::POST, &["sync"], None).await?;
    }
    let service = Service { url: url(), client };
    let mut ask = server.ask(Method::POST, &[&REMOTE[..], &["proof"]].concat(), None).await?;
    ask["name"] = name.as_str().into();
    ask["kind"] = computer::kind().await.into();
    // So that the page asks for no code if none is needed.
    ask["epochs"] = now.epochs;
    let (status, told) = service.post("/v1/pairings", &ask).await?;
    if told["error"] == "invalid_proof" {
        bail!("the account service did not believe this computer. Is its clock right?");
    }
    if !status.is_success() {
        bail!("the account service cannot do this now ({status}). Try again later");
    }
    let opened: Opened = serde_json::from_value(told).context("the account service gave a strange answer")?;
    let code = Newcomer::code();
    println!("Open this page on any device, sign in with your email address, and allow this computer:\n");
    println!("  {}#{}\n", opened.url, code);
    println!("Waiting …");
    let user = wait_for_page(&service, &opened, &now.address).await?;
    println!("\n{name} is now in the account of {}.", user.email);
    let who = json!({"userID": user.id, "email": user.email, "joinCode": code});
    let mut shown = circle(server, Method::PUT, &[], Some(who)).await?;
    let told = server.ask(Method::PUT, &REMOTE, None).await?;
    let now: Status = serde_json::from_value(told)?;
    // Without the keys it goes on later.
    if now.owner.is_some() && !now.listening {
        println!("But remote control did not start. `thinkite stop` and `thinkite start` try it again.");
    }
    match autostart::enable() {
        Ok(true) => println!("Thinkite starts together with this computer."),
        Ok(false) => {}
        Err(error) => println!("Thinkite does not start together with this computer: {error:#}."),
    }

    for _ in 0..TRIES {
        if shown.state == "in" || shown.code.is_some() {
            break;
        }
        // The account service did not answer for a moment. The page shows this code already.
        sleep(PAUSE).await;
        if let Ok(now) = circle(server, Method::POST, &["code"], Some(json!({"code": code}))).await {
            shown = now;
        }
    }
    let Some(code) = shown.code else {
        if shown.state != "in" {
            bail!(
                "the account service did not say whether this computer gets the API keys. Run `thinkite login` again"
            );
        }
        offer(server, &shown.offers).await?;
        if shown.members.len() < 2 {
            println!("\nSign in to Thinkite on your phone or another computer next. It shows a code.");
            println!("To let it in, run `thinkite approve <code>` here.");
        }
        return Ok(());
    };
    wait_for_code(server, &name, &code).await
}

/// Until the user has entered it on another device.
async fn wait_for_code(server: &Server, name: &str, code: &str) -> Result<()> {
    println!(
        "\nOne more step, to use the API keys of your account here. Enter this code in Thinkite on another device:\n"
    );
    println!("  {code}\n");
    println!("If that is a computer without a screen, run `thinkite approve {code}` there.\n");
    println!("Waiting …");
    loop {
        sleep(PAUSE).await;
        let now = circle(server, Method::GET, &[], None).await?;
        if now.state == "in" {
            println!("\n{name} now uses the API keys of your account.");
            return offer(server, &now.offers).await;
        }
        if now.state == "signedOut" {
            bail!("this computer was taken out of the account");
        }
        if now.code.is_none() {
            bail!("the code is void: it was not entered in time, or wrongly. `thinkite devices` shows a new one");
        }
    }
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
    bail!("nobody allowed it in time. Run `thinkite login` again")
}

/// Shows who shares the keys of the account, and a code if this computer does not yet.
pub async fn devices(server: &Server) -> Result<()> {
    let mut now = circle(server, Method::POST, &["sync"], None).await?;
    if now.account.is_none() {
        bail!("this computer is in no account. `thinkite login` changes that");
    }
    if now.state != "in" && now.code.is_none() {
        now = circle(server, Method::POST, &["code"], None).await?;
    }
    if let Some(code) = &now.code {
        println!("This computer does not have the API keys of your account yet.");
        println!("Enter the code {code} on a device that has them. It is good for 15 minutes.");
    }
    if now.state == "in" {
        println!("These devices share the API keys of your account:\n");
        for device in &now.members {
            let is_this = device.public_key == now.public_key;
            println!("  {}{}", device.name, if is_this { " (this computer)" } else { "" });
        }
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
    println!("{} now has the API keys of your account.", member.name);
    Ok(())
}

pub async fn log_out(server: &Server) -> Result<()> {
    let now = circle(server, Method::DELETE, &[], None).await?;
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

pub async fn status(server: Option<Server>) -> Result<()> {
    let Some(server) = server else {
        println!("Server          not running (`thinkite start`)");
        return Ok(());
    };
    println!("Server          running, version {}", server.version());
    let account = circle(&server, Method::GET, &[], None).await?.email;
    println!("Account         {}", account.as_deref().unwrap_or("none (`thinkite login`)"));
    let status: Status = serde_json::from_value(server.ask(Method::GET, &REMOTE, None).await?)?;
    let remote = match (&status.owner, status.listening) {
        (None, _) => "off (`thinkite login`)",
        (Some(_), true) => "on",
        (Some(_), false) => "on, but it did not start",
    };
    println!("Remote control  {remote}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_which_ones_the_user_wants() {
        let offers = ["a", "b", "c"].map(|id| {
            let offer = json!({"id": id, "name": id, "url": null, "isUpdate": false});
            serde_json::from_value::<Offer>(offer).unwrap()
        });
        for (line, expected) in [
            ("none", Some(vec![])),
            ("1 3", Some(vec!["a", "c"])),
            ("2,3", Some(vec!["b", "c"])),
            ("0", None),
            ("4", None),
            ("all", None),
        ] {
            assert_eq!(pick(line, &offers), expected, "{line}");
        }
    }
}
