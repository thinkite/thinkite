//! Tool servers: programs on this machine, servers elsewhere, and those inside the clients that use this server.
//!
//! Each folder has its own set, because each has its own settings.

mod ask;
mod client;
pub mod command;
pub mod config;
mod login;
mod process;
mod server;
mod socket;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use indexmap::IndexMap;
use rmcp::RoleClient;
use rmcp::model::{CallToolResult, GetPromptResult, JsonObject, Prompt, ReadResourceResult, Tool};
use rmcp::transport::IntoTransport;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::account::Integration;
use crate::account::login::Logins;
use crate::account::store::Store;
use crate::browser::{self, Browsers};
use crate::config::{Config, Entry};
use crate::db::Database;
use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::form::Forms;
use crate::lock::Locks;
use crate::paths::Paths;
use crate::project::Location;
use crate::script::signature::expression;
use crate::sort;
use ask::{Handler, List};
use client::{Client, Trouble};
use server::Server;
pub use socket::attend;

/// How long programs may take to end when the server stops.
const FAREWELL: Duration = Duration::from_secs(4);

impl List {
    fn event(self) -> &'static str {
        match self {
            Self::Tools => "mcp.tools.changed",
            // Clients know them as commands.
            Self::Prompts => "command.updated",
            Self::Resources => "mcp.resources.changed",
        }
    }
}

/// A tool of a server, the way the agent sees it.
#[derive(Debug, PartialEq)]
pub struct Offered {
    pub server: String,
    pub tool: Tool,
    /// Whether the model may call it without a script.
    pub direct: bool,
}

/// Models only accept these characters in the name of a tool.
pub fn clean(name: &str) -> String {
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
    // Counted the way the clients count.
    name.encode_utf16().map(|unit| char::from_u32(unit.into()).filter(|&c| allowed(c)).unwrap_or('_')).collect()
}

impl Offered {
    fn new(server: &str, tool: Tool, direct: bool) -> Self {
        Self { server: server.to_owned(), tool, direct }
    }

    pub fn namespace(&self) -> String {
        clean(&self.server)
    }

    /// Its name inside the namespace.
    pub fn short_name(&self) -> String {
        clean(&self.tool.name)
    }

    /// Its name for the model, and for the rules.
    pub fn name(&self) -> String {
        format!("{}_{}", self.namespace(), self.short_name())
    }

    /// How a script calls it.
    pub fn expression(&self) -> String {
        expression([&*self.namespace(), &*self.short_name()])
    }
}

/// What all servers share.
pub struct Hub {
    db: Database,
    bus: Bus,
    forms: Arc<Forms>,
    accounts: Arc<Store>,
    http: reqwest::Client,
    home: PathBuf,
    browsers: Browsers,
    /// One renewal of a token at a time.
    locks: Arc<Locks<String>>,
    tasks: TaskTracker,
    stop: CancellationToken,
}

impl Hub {
    fn announce(&self, what: &str, server: &str, location: &Location) {
        let about = if what.starts_with("mcp.") { json!({"server": server}) } else { json!({}) };
        self.bus.publish(Event::new(what, about).at(location.clone()));
    }
}

/// The servers of all folders.
pub struct Servers {
    hub: Arc<Hub>,
    config: Arc<Config>,
    places: Mutex<HashMap<String, Arc<Place>>>,
    pub logins: Logins,
}

/// The servers of one folder.
pub struct Place {
    location: Location,
    hub: Arc<Hub>,
    /// The settings that are in effect.
    entries: Mutex<Option<Arc<Vec<Entry>>>>,
    servers: Mutex<IndexMap<String, Arc<Server>>>,
    /// Clients that offer tools themselves. Of several with the same name the last one counts.
    guests: Mutex<IndexMap<String, Vec<Arc<Guest>>>>,
}

/// The tools of a client.
struct Guest {
    client: Client,
    tools: Mutex<Arc<Vec<Arc<Offered>>>>,
}

#[derive(Debug, Serialize)]
pub struct Resources {
    resources: Vec<Value>,
    templates: Vec<Value>,
}

impl Resources {
    /// Pages are for clients to show, not for the model.
    pub fn leave_out_pages(&mut self) {
        let is_page = |one: &Value, key: &str| one[key].as_str().is_some_and(|uri| uri.starts_with("ui://"));
        self.resources.retain(|one| !is_page(one, "uri"));
        self.templates.retain(|one| !is_page(one, "uriTemplate"));
    }
}

impl Servers {
    pub fn new(
        db: Database,
        bus: Bus,
        config: Arc<Config>,
        forms: Arc<Forms>,
        accounts: Arc<Store>,
        http: reqwest::Client,
        paths: &Paths,
    ) -> Arc<Self> {
        let hub = Hub {
            db,
            bus,
            forms,
            accounts,
            http,
            home: paths.home.clone(),
            browsers: Browsers::new(paths.browser.clone()),
            locks: Arc::default(),
            tasks: TaskTracker::new(),
            stop: CancellationToken::new(),
        };
        let servers =
            Arc::new(Self { hub: Arc::new(hub), config, places: Mutex::default(), logins: Logins::default() });
        tokio::spawn(servers.clone().follow());
        servers
    }

    /// The servers of a folder, as the settings want them right now.
    pub async fn at(&self, location: &Location) -> Result<Arc<Place>> {
        let entries = self.config.entries(&location.directory).await?;
        let place = {
            let mut places = self.places.lock().unwrap();
            let new = || {
                Arc::new(Place {
                    location: location.clone(),
                    hub: self.hub.clone(),
                    entries: Mutex::default(),
                    servers: Mutex::default(),
                    guests: Mutex::default(),
                })
            };
            places.entry(location.directory.clone()).or_insert_with(new).clone()
        };
        place.arrange(entries);
        Ok(place)
    }

    /// Keeps up with settings and accounts that change.
    async fn follow(self: Arc<Self>) {
        if let Err(error) = server::sweep(&self.hub).await {
            tracing::warn!("cannot clear away old tools: {error:#}");
        }
        let mut events = self.hub.bus.subscribe();
        loop {
            let event = tokio::select! {
                event = events.recv() => event,
                () = self.hub.stop.cancelled() => return,
            };
            let places: Vec<_> = self.places.lock().unwrap().values().cloned().collect();
            match event {
                Ok(Event { kind, location: Some(location), .. }) if kind == "config.updated" => {
                    if places.iter().any(|place| place.location == location) {
                        // The folder may be gone.
                        let _ = self.at(&location).await;
                    }
                }
                Ok(Event { kind, data, .. }) if kind == "credential.switched" => {
                    let integration = data["integrationID"].as_str().map(str::to_owned);
                    let servers = places.iter().flat_map(|place| place.all());
                    for server in servers.filter(|server| server.integration() == integration) {
                        self.hub.tasks.spawn(async move { server.switch_account().await });
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return,
                _ => {}
            }
        }
    }

    /// Stops all of them, because the server stops.
    pub async fn close(&self) {
        self.hub.stop.cancel();
        self.hub.browsers.close();
        let places: Vec<_> = self.places.lock().unwrap().drain().map(|(_, place)| place).collect();
        join_all(places.iter().flat_map(|place| place.all()).map(|server| async move { server.remove().await })).await;
        self.hub.tasks.close();
        if tokio::time::timeout(FAREWELL, self.hub.tasks.wait()).await.is_err() {
            tracing::warn!("some tool servers did not end in time");
        }
    }

    /// Starts to log in at one of the servers.
    pub async fn log_in(&self, place: &Place, integration: &str) -> Result<Value> {
        let server = place.all().into_iter().find(|server| server.integration().as_deref() == Some(integration));
        let server = server.ok_or_else(|| Error::IntegrationNotFound(integration.to_owned()))?;
        let config::Kind::Remote(remote) = &server.config.kind else {
            return Err(Error::IntegrationNotFound(integration.to_owned()));
        };
        login::begin(&self.logins, &server.name, remote, self.hub.accounts.clone()).await
    }
}

impl Place {
    fn all(&self) -> Vec<Arc<Server>> {
        self.servers.lock().unwrap().values().cloned().collect()
    }

    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = self.all().iter().map(|server| server.name.to_string()).collect();
        names.sort_by(|a, b| sort::by_name(a, b));
        names
    }

    fn find(&self, name: &str) -> Option<Arc<Server>> {
        self.servers.lock().unwrap().get(name).cloned()
    }

    /// Starts, stops and replaces servers until they fit the settings.
    fn arrange(&self, entries: Arc<Vec<Entry>>) {
        let mut current = self.entries.lock().unwrap();
        if current.as_ref().is_some_and(|current| Arc::ptr_eq(current, &entries)) {
            return;
        }
        let mut wanted = config::servers(&entries);
        *current = Some(entries);
        let mut servers = self.servers.lock().unwrap();
        let mut old = vec![];
        servers.retain(|name, server| {
            let stays = wanted.get(name).is_some_and(|wanted| *wanted == server.config);
            if stays {
                wanted.shift_remove(name);
            } else {
                old.push(server.clone());
            }
            stays
        });
        for (name, config) in wanted {
            let server = Server::new(&name, config, self.location.clone(), self.hub.clone());
            let before = old.iter().position(|old| *old.name == *name).map(|index| old.remove(index));
            servers.insert(name, server.clone());
            self.hub.tasks.spawn(async move {
                if let Some(before) = before {
                    before.remove().await;
                }
                server.begin().await;
            });
        }
        for server in old {
            let (hub, location) = (self.hub.clone(), self.location.clone());
            self.hub.tasks.spawn(async move {
                server.remove().await;
                hub.announce("mcp.status.changed", &server.name, &location);
            });
        }
    }

    pub fn shown(&self) -> Vec<Value> {
        let mut servers = self.all();
        servers.sort_by(|a, b| sort::by_name(&a.name, &b.name));
        servers.iter().map(|server| server.shown()).collect()
    }

    /// The accounts one can have at these servers.
    pub fn integrations(&self) -> Vec<Integration> {
        let one = |server: &Arc<Server>| match &server.config.kind {
            config::Kind::Remote(remote) => Some(login::integration(&server.name, remote)),
            config::Kind::Local(_) => None,
        };
        self.all().iter().filter_map(one).collect()
    }

    fn known(&self, name: &str) -> Result<Arc<Server>> {
        self.find(name).ok_or_else(|| Error::ToolServerNotFound(name.to_owned()))
    }

    pub async fn connect(&self, name: &str) -> Result<()> {
        let server = self.known(name)?;
        // It goes on even if whoever wanted it does not wait.
        let connect = self.hub.tasks.spawn(async move { server.connect().await });
        connect.await.map_err(|error| anyhow::anyhow!(error).into())
    }

    pub async fn disconnect(&self, name: &str) -> Result<()> {
        let server = self.known(name)?;
        let disconnect = self.hub.tasks.spawn(async move { server.disconnect().await });
        disconnect.await.map_err(|error| anyhow::anyhow!(error).into())
    }

    /// Gives servers that are just starting a moment to do so.
    pub async fn settle(&self) {
        join_all(self.all().iter().map(Server::settle)).await;
    }

    fn guest(&self, name: &str) -> Option<Arc<Guest>> {
        self.guests.lock().unwrap().get(name)?.last().cloned()
    }

    /// All tools there are right now, by server and name.
    pub fn tools(&self) -> Vec<Arc<Offered>> {
        let guests: Vec<_> = {
            let guests = self.guests.lock().unwrap();
            guests
                .values()
                .filter_map(|guests| guests.last())
                .map(|guest| guest.tools.lock().unwrap().clone())
                .collect()
        };
        let mut tools: Vec<_> = guests.iter().flat_map(|tools| tools.iter().cloned()).collect();
        let taken: HashSet<_> = tools.iter().map(|tool| (tool.server.clone(), tool.tool.name.clone())).collect();
        for server in self.all() {
            let own = server.tools();
            let free = own.iter().filter(|tool| !taken.contains(&(tool.server.clone(), tool.tool.name.clone())));
            tools.extend(free.cloned());
        }
        if self.has_browser() {
            tools.extend(self.hub.browsers.tools());
        }
        tools.sort_by(|a, b| {
            sort::by_name(&a.server, &b.server).then_with(|| sort::by_name(&a.tool.name, &b.tool.name))
        });
        tools
    }

    /// Somebody's own server with that name goes first.
    fn has_browser(&self) -> bool {
        self.find(browser::NAME).is_none() && self.guest(browser::NAME).is_none()
    }

    /// What the servers say about how to use them.
    pub fn instructions(&self) -> Vec<(String, String)> {
        let mut all: IndexMap<String, String> = IndexMap::new();
        for server in self.all() {
            all.extend(server.instructions().map(|text| (server.name.to_string(), text)));
        }
        for (name, guests) in &*self.guests.lock().unwrap() {
            let text = guests.last().and_then(|guest| guest.client.instructions.clone());
            all.extend(text.map(|text| (name.clone(), text)));
        }
        if self.has_browser() {
            all.insert(browser::NAME.to_owned(), browser::INSTRUCTIONS.to_owned());
        }
        let mut all: Vec<_> = all.into_iter().collect();
        all.sort_by(|(a, _), (b, _)| sort::by_name(a, b));
        all
    }

    /// Runs a tool. The error is for the model.
    pub async fn call(&self, offered: &Offered, input: JsonObject, session: &str) -> Result<CallToolResult, String> {
        let (name, tool) = (&offered.server, &*offered.tool.name);
        if name == browser::NAME && self.has_browser() {
            return self.hub.browsers.call(tool, input, session, &self.location.directory).await;
        }
        let failed = |owner: &str, trouble: &Trouble| match trouble {
            Trouble::Closed(why) if owner == "server" && !why.contains("exited") => format!(
                "MCP tool \"{tool}\" on {owner} \"{name}\" lost its reply before it finished. It may already have run, \
                 and it was not repeated. Check before calling it again."
            ),
            trouble => format!("MCP tool \"{tool}\" on {owner} \"{name}\" failed: {trouble}"),
        };
        let server = self.find(name);
        if let Some(guest) = self.guest(name) {
            let has_it = guest.tools.lock().unwrap().iter().any(|own| own.tool.name == tool);
            if has_it || server.is_none() {
                return guest.client.call(tool, input, session).await.map_err(|trouble| failed("client", &trouble));
            }
        }
        let server = server.ok_or_else(|| format!("MCP server \"{name}\" is not available"))?;
        let client = server.ready().await?;
        let result = client.call(tool, input, session).await;
        if let Err(trouble @ (Trouble::Login | Trouble::Closed(_))) = &result {
            server.lost(&client, trouble).await;
        }
        result.map_err(|trouble| failed("server", &trouble))
    }

    /// Everything one can read at the servers that are connected.
    pub async fn resources(&self, only: Option<&str>) -> Resources {
        let mut servers = self.all();
        servers.retain(|server| only.is_none_or(|only| *server.name == *only));
        servers.sort_by(|a, b| sort::by_name(&a.name, &b.name));
        let lists = join_all(servers.iter().map(|server| async {
            let (resources, templates) = server.client()?.resources().await.ok()?;
            let shown = |name: &str, uri: (&str, &str), about: [(&str, &Option<String>); 2]| {
                let mut shown = json!({"server": server.name, "name": name, uri.0: uri.1});
                for (key, value) in about {
                    if let Some(value) = value {
                        shown[key] = value.as_str().into();
                    }
                }
                shown
            };
            let mut resources: Vec<_> = resources
                .iter()
                .map(|one| {
                    let about = [("description", &one.description), ("mimeType", &one.mime_type)];
                    ((one.name.clone(), one.uri.clone()), shown(&one.name, ("uri", &one.uri), about))
                })
                .collect();
            let mut templates: Vec<_> = templates
                .iter()
                .map(|one| {
                    let about = [("description", &one.description), ("mimeType", &one.mime_type)];
                    let address = ("uriTemplate", &*one.uri_template);
                    ((one.name.clone(), one.uri_template.clone()), shown(&one.name, address, about))
                })
                .collect();
            for list in [&mut resources, &mut templates] {
                list.sort_by(|((a, c), _), ((b, d), _)| sort::by_name(a, b).then_with(|| sort::by_name(c, d)));
            }
            let plain = |list: Vec<(_, Value)>| list.into_iter().map(|(_, shown)| shown).collect::<Vec<_>>();
            Some((plain(resources), plain(templates)))
        }))
        .await;
        let (resources, templates): (Vec<_>, Vec<_>) = lists.into_iter().flatten().unzip();
        Resources { resources: resources.concat(), templates: templates.concat() }
    }

    pub async fn read(&self, server: &str, uri: &str) -> Result<ReadResourceResult, String> {
        let server = self.known(server).map_err(|error| error.to_string())?;
        server.ready().await?.read(uri).await.map_err(|trouble| trouble.to_string())
    }

    /// The prompts of the servers, by server and name.
    pub fn prompts(&self) -> Vec<(String, Prompt)> {
        let of = |server: &Arc<Server>| {
            let name = server.name.to_string();
            server.prompts().into_iter().map(move |prompt| (name.clone(), prompt)).collect::<Vec<_>>()
        };
        let mut prompts: Vec<_> = self.all().iter().flat_map(of).collect();
        prompts.sort_by(|(a, c), (b, d)| sort::by_name(a, b).then_with(|| sort::by_name(&c.name, &d.name)));
        prompts
    }

    pub async fn prompt(&self, server: &str, name: &str, arguments: JsonObject) -> Result<GetPromptResult, String> {
        let server = self.find(server).ok_or_else(|| format!("MCP server \"{server}\" is not available"))?;
        server.ready().await?.prompt(name, arguments).await.map_err(|trouble| trouble.to_string())
    }

    /// Offers the tools of a client for as long as it stays.
    async fn attach<E, A>(
        &self,
        name: &str,
        transport: impl IntoTransport<RoleClient, E, A>,
        gone: CancellationToken,
    ) -> Result<(), Trouble>
    where
        E: std::error::Error + Send + Sync + 'static,
    {
        let (changed, mut changes) = mpsc::unbounded_channel();
        let handler = Handler {
            server: name.into(),
            location: self.location.clone(),
            forms: self.hub.forms.clone(),
            changed,
            links: Arc::default(),
        };
        let client = Client::attach(transport, gone, handler).await?;
        let list = async |client: &Client| {
            let tools = client.tools().await?;
            Ok::<_, Trouble>(Arc::new(
                tools.into_iter().map(|tool| Arc::new(Offered::new(name, tool, false))).collect(),
            ))
        };
        let tools = Mutex::new(list(&client).await?);
        let guest = Arc::new(Guest { client, tools });
        self.guests.lock().unwrap().entry(name.to_owned()).or_default().push(guest.clone());
        let announce = || self.hub.announce(List::Tools.event(), name, &self.location);
        announce();
        loop {
            tokio::select! {
                _ = guest.client.ended() => break,
                () = self.hub.stop.cancelled() => break,
                Some(change) = changes.recv() => {
                    if change == List::Tools && let Ok(tools) = list(&guest.client).await {
                        *guest.tools.lock().unwrap() = tools;
                        announce();
                    }
                }
            }
        }
        {
            let mut guests = self.guests.lock().unwrap();
            if let Some(others) = guests.get_mut(name) {
                others.retain(|other| !Arc::ptr_eq(other, &guest));
                if others.is_empty() {
                    guests.shift_remove(name);
                }
            }
        }
        guest.client.close();
        announce();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_for_the_model() {
        assert_eq!(clean("my server.v1"), "my_server_v1");
        // One replacement for each half of a pair, as in JavaScript.
        assert_eq!(clean("a😀"), "a__");
    }
}
