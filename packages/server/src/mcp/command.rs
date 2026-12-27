//! `thinkite mcp`: the tool servers of the current folder on the command line. The running server does the work.

use std::io::{IsTerminal, stdin, stdout};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::Subcommand;
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep};

use crate::service::Server;

/// How often to look again, and how long servers may take to start.
const PAUSE: Duration = Duration::from_millis(300);
const START: Duration = Duration::from_secs(10);

#[derive(Subcommand)]
pub enum Action {
    /// Show the servers and whether they work.
    List,
    /// Sign in to a server with the browser. It takes the place of an earlier sign-in once it is done.
    Auth {
        /// Not needed if only one server waits for it.
        name: Option<String>,
    },
    /// Forget the sign-in to a server.
    Logout { name: String },
}

#[derive(Deserialize)]
struct Shown {
    name: String,
    status: Status,
    #[serde(rename = "integrationID")]
    integration: Option<String>,
}

#[derive(Deserialize)]
struct Status {
    status: String,
    error: Option<String>,
}

impl Shown {
    fn waits_for_login(&self) -> bool {
        self.status.status == "needs_auth"
    }

    fn state(&self) -> String {
        match (self.status.status.as_str(), &self.status.error) {
            ("needs_auth", _) => format!("needs a sign-in: thinkite mcp auth {}", self.name),
            ("failed", Some(error)) => format!("failed: {error}"),
            (state, _) => state.to_owned(),
        }
    }

    fn line(&self, width: usize) -> String {
        let sign = match self.status.status.as_str() {
            "connected" => '✓',
            "needs_auth" => '!',
            "failed" => '✗',
            _ => '○',
        };
        format!("{sign} {:width$}  {}", self.name, self.state())
    }
}

/// The servers, once those that are asked for have started or failed to.
async fn servers(server: &Server, wanted: impl Fn(&Shown) -> bool) -> Result<Vec<Shown>> {
    let deadline = Instant::now() + START;
    loop {
        let shown: Vec<Shown> = serde_json::from_value(server.ask(Method::GET, &["mcp"], None).await?)?;
        let starts = shown.iter().any(|one| wanted(one) && one.status.status == "pending");
        if !starts || Instant::now() > deadline {
            return Ok(shown);
        }
        sleep(PAUSE).await;
    }
}

pub async fn run(action: Action, server: &Server) -> Result<()> {
    match action {
        Action::List => list(server).await,
        Action::Auth { name } => log_in(server, name).await,
        Action::Logout { name } => log_out(server, &name).await,
    }
}

async fn list(server: &Server) -> Result<()> {
    let servers = servers(server, |_| true).await?;
    if servers.is_empty() {
        println!("There are no MCP servers for this folder.");
    }
    let width = servers.iter().map(|one| one.name.chars().count()).max().unwrap_or_default();
    servers.iter().for_each(|one| println!("{}", one.line(width)));
    Ok(())
}

/// The accounts for a server that were stored here.
async fn accounts(server: &Server, integration: &str) -> Result<Vec<String>> {
    let shown = server.ask(Method::GET, &["integration", integration], None).await?;
    let stored = shown["connections"].as_array().into_iter().flatten().filter(|one| one["type"] == "credential");
    Ok(stored.filter_map(|one| one["id"].as_str().map(str::to_owned)).collect())
}

async fn log_out(server: &Server, name: &str) -> Result<()> {
    let all = servers(server, |_| false).await?;
    let one = all.into_iter().find(|one| one.name == name).with_context(|| unknown(name))?;
    let stored = match &one.integration {
        Some(integration) => accounts(server, integration).await?,
        None => vec![],
    };
    for account in &stored {
        server.ask(Method::DELETE, &["credential", account], None).await?;
    }
    println!("{}", if stored.is_empty() { "There is no sign-in for it." } else { "The sign-in is forgotten." });
    Ok(())
}

fn unknown(name: &str) -> String {
    format!("there is no MCP server called {name} for this folder. `thinkite mcp list` shows them")
}

fn choose(servers: Vec<Shown>, name: Option<String>) -> Result<Shown> {
    if let Some(name) = name {
        return servers.into_iter().find(|one| one.name == name).with_context(|| unknown(&name));
    }
    let mut waiting: Vec<_> = servers.into_iter().filter(Shown::waits_for_login).collect();
    if waiting.len() > 1 {
        let names: Vec<_> = waiting.iter().map(|one| one.name.as_str()).collect();
        bail!("more than one server waits for a sign-in, so say which: {}", names.join(", "));
    }
    waiting.pop().context("no server waits for a sign-in. To sign in again, say to which")
}

async fn log_in(server: &Server, name: Option<String>) -> Result<()> {
    let wanted = name.clone();
    let all = servers(server, |one| wanted.as_ref().is_none_or(|name| *name == one.name)).await?;
    let Shown { name, integration, .. } = choose(all, name)?;
    let integration = integration.with_context(|| format!("{name} does not take a sign-in with the browser"))?;
    let shown = server.ask(Method::GET, &["integration", &integration], None).await?;
    let method = shown["methods"].as_array().into_iter().flatten().find(|method| method["type"] == "oauth");
    let method = method.with_context(|| format!("{name} does not take a sign-in with the browser"))?;
    let earlier = accounts(server, &integration).await?;

    let base = ["integration", integration.as_str(), "connect", "oauth"];
    let login = server.ask(Method::POST, &base, Some(json!({"methodID": method["id"]}))).await?;
    let (id, url) = (login["attemptID"].as_str(), login["url"].as_str());
    let (id, url) = id.zip(url).context("the server did not say where to sign in")?;
    let attempt = [&base[..], &[id]].concat();
    println!("Sign in to {name} in the browser. If it does not open, go to:\n\n{url}\n");
    open(url);
    tokio::select! {
        result = finish(server, &attempt) => result?,
        _ = tokio::signal::ctrl_c() => {
            server.ask(Method::DELETE, &attempt, None).await?;
            bail!("given up");
        }
    }

    // Only now, so that an earlier sign-in still counts if this one fails.
    for account in earlier {
        server.ask(Method::DELETE, &["credential", &account], None).await?;
    }
    let all = servers(server, |one| one.name == name).await?;
    match all.iter().find(|one| one.name == name) {
        Some(one) if one.status.status == "connected" => println!("Signed in. {name} is connected."),
        Some(one) => println!("Signed in, but {name} does not work yet: {}", one.state()),
        None => println!("Signed in."),
    }
    Ok(())
}

/// Waits for the browser, or for the address it ended at: that of another computer cannot come back to this one.
async fn finish(server: &Server, attempt: &[&str]) -> Result<()> {
    let mut pasted = lines();
    loop {
        tokio::select! {
            Some(line) = pasted.recv() => {
                let complete = [attempt, &["complete"]].concat();
                server.ask(Method::POST, &complete, Some(json!({"code": line}))).await?;
            }
            () = sleep(PAUSE) => {}
        }
        let now = server.ask(Method::GET, attempt, None).await?;
        match now["status"].as_str() {
            Some("pending") => {}
            Some("complete") => return Ok(()),
            Some("expired") => bail!("nobody signed in, so it is given up"),
            _ => bail!("the sign-in failed: {}", now["message"].as_str().unwrap_or("no reason given")),
        }
    }
}

/// What the user types, if somebody is there.
fn lines() -> mpsc::UnboundedReceiver<String> {
    let (send, lines) = mpsc::unbounded_channel();
    if stdin().is_terminal() && stdout().is_terminal() {
        println!("If the browser is on another computer, paste the address here that it ends at, and press Enter.");
        // It may wait for ever, but ends with the program.
        std::thread::spawn(move || {
            let typed = stdin().lines().map_while(Result::ok).filter(|line| !line.trim().is_empty());
            typed.map(|line| send.send(line)).take_while(Result::is_ok).for_each(drop);
        });
    }
    lines
}

fn open(url: &str) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let quiet = Command::new(opener).arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    // The address is on the screen as well.
    drop(quiet);
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn shown(name: &str, state: Value) -> Shown {
        serde_json::from_value(json!({"name": name, "status": state, "integrationID": "mcp_1"})).unwrap()
    }

    #[test]
    fn a_line_says_what_to_do() {
        let line = |state| shown("docs", state).line(6);
        assert_eq!(line(json!({"status": "connected"})), "✓ docs    connected");
        assert_eq!(line(json!({"status": "needs_auth"})), "! docs    needs a sign-in: thinkite mcp auth docs");
        assert_eq!(line(json!({"status": "failed", "error": "no such program"})), "✗ docs    failed: no such program");
        assert_eq!(line(json!({"status": "disabled"})), "○ docs    disabled");
    }

    #[test]
    fn the_name_can_be_left_out_if_it_is_clear() {
        let all = |names: &[&str]| {
            let mut all = vec![shown("fine", json!({"status": "connected"}))];
            all.extend(names.iter().map(|name| shown(name, json!({"status": "needs_auth"}))));
            all
        };
        assert_eq!(choose(all(&["a"]), None).unwrap().name, "a");
        assert_eq!(choose(all(&["a", "b"]), Some("fine".to_owned())).unwrap().name, "fine");
        assert!(choose(all(&["a", "b"]), None).err().unwrap().to_string().ends_with("a, b"));
        assert!(choose(all(&[]), None).is_err());
        assert!(choose(all(&["a"]), Some("c".to_owned())).is_err());
    }
}
