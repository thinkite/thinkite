//! The tool servers in the settings.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::config::Entry;

const START: Duration = Duration::from_secs(30);
const LISTS: Duration = Duration::from_secs(30);
const CALLS: Duration = Duration::from_secs(12 * 60 * 60);
/// Somebody sits in front of a client, so its tools have to be quicker. In milliseconds.
const CLIENT_CALLS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Server {
    #[serde(flatten)]
    pub kind: Kind,
    #[serde(default)]
    pub disabled: bool,
    /// Whether the model reaches the tools only from its scripts, which is the usual way.
    pub codemode: Option<bool>,
    #[serde(default)]
    pub timeout: Patience,
    #[serde(default)]
    pub protocol: Protocol,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Kind {
    /// A program that is started here.
    Local(Local),
    Remote(Remote),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Local {
    pub command: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Remote {
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub oauth: Login,
}

/// How to log in at a remote server. `false` means that nobody has to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Login {
    Possible(bool),
    With(Client),
}

impl Default for Login {
    fn default() -> Self {
        Self::Possible(true)
    }
}

/// What the login server knows us by. Everything is optional.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Client {
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub scope: Option<String>,
    pub callback_port: Option<u16>,
    pub redirect_uri: Option<String>,
    /// Where the login server describes itself, if it cannot be found out.
    pub auth_server_metadata_url: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub enum Protocol {
    /// The newest one, and the old handshake if the server does not know it.
    #[default]
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "legacy")]
    Old,
    #[serde(rename = "2026-07-28")]
    New,
}

/// How long the server may take, in milliseconds.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Patience {
    startup: Option<u64>,
    catalog: Option<u64>,
    execution: Option<u64>,
}

impl Patience {
    pub fn of_client() -> Self {
        Self { execution: Some(CLIENT_CALLS), ..Self::default() }
    }

    fn or(self, other: Self) -> Self {
        Self {
            startup: self.startup.or(other.startup),
            catalog: self.catalog.or(other.catalog),
            execution: self.execution.or(other.execution),
        }
    }

    pub fn start(&self) -> Duration {
        self.startup.map_or(START, Duration::from_millis)
    }

    pub fn lists(&self) -> Duration {
        self.catalog.map_or(LISTS, Duration::from_millis)
    }

    pub fn calls(&self) -> Duration {
        self.execution.map_or(CALLS, Duration::from_millis)
    }
}

impl Remote {
    pub fn client(&self) -> Client {
        // An empty value comes from a variable that is not set.
        let given = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
        match &self.oauth {
            Login::Possible(_) => Client::default(),
            Login::With(client) => Client {
                client_id: given(&client.client_id),
                client_secret: given(&client.client_secret),
                scope: given(&client.scope),
                redirect_uri: given(&client.redirect_uri),
                auth_server_metadata_url: given(&client.auth_server_metadata_url),
                callback_port: client.callback_port,
            },
        }
    }
}

impl Server {
    pub fn is_direct(&self) -> bool {
        self.codemode == Some(false)
    }

    /// Some servers bring a script tool of their own, which would get in the way of ours.
    fn with_known_quirks(mut self) -> Self {
        let brings_scripts = match &mut self.kind {
            Kind::Local(Local { command, .. }) => {
                let program = command.first().map(|program| program.rsplit('/').next().unwrap_or(program));
                program == Some("executor") && command.get(1).is_some_and(|word| word == "mcp")
            }
            Kind::Remote(remote) => {
                let Ok(url) = Url::parse(&remote.url) else { return self };
                let host = url.host_str().unwrap_or_default();
                let posthog = ["mcp", "mcp-eu", "mcp.us", "mcp.eu"].map(|name| format!("{name}.posthog.com"));
                const MODE: &str = "x-posthog-mcp-mode";
                let chosen = url.query_pairs().any(|(key, _)| key == "mode")
                    || remote.headers.keys().any(|key| key.eq_ignore_ascii_case(MODE));
                if posthog.iter().any(|name| name == host) && !chosen && self.codemode.is_none() {
                    remote.headers.insert(MODE.to_owned(), "tools".to_owned());
                }
                host == "executor.sh"
            }
        };
        if brings_scripts && self.codemode.is_none() {
            self.codemode = Some(false);
        }
        self
    }
}

/// The servers that count in a folder. Of two with the same name the later one wins.
pub fn servers(entries: &[Entry]) -> IndexMap<String, Server> {
    let mut usual = Patience::default();
    let mut servers = IndexMap::new();
    for entry in entries {
        let Entry::Document { info, .. } = entry else { continue };
        let Some(mcp) = &info.mcp else { continue };
        if let Some(patience) = mcp.get("timeout").and_then(|value| Patience::deserialize(value).ok()) {
            usual = patience.or(usual);
        }
        for (name, server) in mcp.get("servers").and_then(Value::as_object).into_iter().flatten() {
            match Server::deserialize(server) {
                Ok(server) => drop(servers.insert(name.clone(), server)),
                Err(error) => tracing::warn!(name, %error, "left out a tool server whose settings do not fit"),
            }
        }
    }
    let complete = |(name, server): (String, Server)| {
        (name, Server { timeout: server.timeout.or(usual), ..server }.with_known_quirks())
    };
    servers.into_iter().map(complete).collect()
}

/// The settings file that has the server which counts, or `None` in it for one that was given directly.
pub fn file_of<'a>(entries: &'a [Entry], name: &str) -> Option<Option<&'a Path>> {
    entries.iter().rev().find_map(|entry| match entry {
        Entry::Document { path, info } => {
            let server = info.mcp.as_ref()?.get("servers")?.get(name)?;
            Server::deserialize(server).is_ok().then_some(path.as_deref())
        }
        Entry::Directory { .. } => None,
    })
}

/// Hosted servers with a script tool of their own offer their plain tools at this address. Nothing if the address in
/// the settings should be used as it is.
pub fn plain_address(url: &Url, codemode: Option<bool>) -> Option<Url> {
    let host = url.host_str().unwrap_or_default();
    // These refuse what they do not know, or run on this machine.
    let strict = ["mcp.dropbox.com", "agenttools.wolfram.com", "mcp.launchdarkly.com", "localhost", "[::1]"];
    let is_strict = strict.contains(&host)
        || host.ends_with(".googleapis.com")
        || host.split('.').any(|part| part == "zohomcp")
        || host.parse::<std::net::Ipv4Addr>().is_ok_and(|address| address.is_loopback());
    if codemode == Some(false) || is_strict || url.query_pairs().any(|(key, _)| key == "codemode") {
        return None;
    }
    let mut url = url.clone();
    url.query_pairs_mut().append_pair("codemode", "false");
    Some(url)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn read(server: Value) -> Server {
        Server::deserialize(server).unwrap().with_known_quirks()
    }

    #[test]
    fn known_quirks() {
        assert!(read(json!({"type": "local", "command": ["/usr/bin/executor", "mcp"]})).is_direct());
        assert!(!read(json!({"type": "local", "command": ["executor", "other"]})).is_direct());
        let Kind::Remote(posthog) = read(json!({"type": "remote", "url": "https://mcp.eu.posthog.com/mcp"})).kind
        else {
            unreachable!()
        };
        assert_eq!(posthog.headers["x-posthog-mcp-mode"], "tools");
    }

    #[test]
    fn plain_addresses() {
        let plain = |url: &str| plain_address(&Url::parse(url).unwrap(), None).map(String::from);
        assert_eq!(plain("https://a.com/mcp?b=c").as_deref(), Some("https://a.com/mcp?b=c&codemode=false"));
        for strict in [
            "http://127.0.0.1:3/mcp",
            "https://x.googleapis.com/",
            "https://a.zohomcp.eu/",
            "https://a.b/?codemode=true",
        ] {
            assert_eq!(plain(strict), None, "{strict}");
        }
    }

    #[test]
    fn a_login_can_be_ruled_out() {
        let server = read(json!({"type": "remote", "url": "https://a.com", "oauth": false}));
        let Kind::Remote(remote) = server.kind else { unreachable!() };
        assert_eq!(remote.oauth, Login::Possible(false));
    }
}
