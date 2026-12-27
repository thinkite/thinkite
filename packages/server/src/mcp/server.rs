//! One tool server from the settings: when it is started, what it offers, and what happens when it is gone.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmcp::model::{Prompt, Tool};
use rmcp::transport::auth::AuthClient;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::ask::{Handler, List};
use super::client::{Client, Dial, Trouble};
use super::config::{self, Kind};
use super::{Hub, Offered, login};
use crate::error::Result;
use crate::id;
use crate::project::Location;

/// How long a step of the agent waits for a server that starts for the first time.
const GRACE: Duration = Duration::from_secs(2);
/// The longest pause before a server that was lost is tried again.
const LOST: Duration = Duration::from_secs(10);
/// How often a server that never worked is tried again.
const TRIES: u32 = 6;
const SAVED: &str = "mcp/tools/";
/// How long the tools of a server that is not used any more are kept.
const MONTH: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq)]
enum Phase {
    Pending,
    Connected,
    Disabled,
    Failed(String),
    Login(String),
}

/// What a server offers. It is kept in the database, so that the model knows the tools before the server has started.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Known {
    updated: i64,
    instructions: Option<String>,
    tools: Vec<Tool>,
}

struct Live {
    client: Arc<Client>,
    over: CancellationToken,
}

#[derive(Clone, Copy)]
struct Retry {
    failures: u32,
    at: Instant,
}

struct State {
    phase: Phase,
    live: Option<Live>,
    /// As last seen, also when the connection is gone.
    known: Option<Known>,
    offered: Arc<Vec<Arc<Offered>>>,
    prompts: Vec<Prompt>,
    /// Only tried again when somebody needs the server.
    retry: Option<Retry>,
    /// An attempt that is worth waiting for.
    attempt: Option<(Instant, CancellationToken)>,
    has_worked: bool,
}

pub struct Server {
    pub name: Arc<str>,
    pub config: config::Server,
    location: Location,
    hub: Arc<Hub>,
    state: Mutex<State>,
    /// Starting and stopping take their time, and only one of them may go on.
    turn: tokio::sync::Mutex<()>,
}

impl Server {
    pub fn new(name: &str, config: config::Server, location: Location, hub: Arc<Hub>) -> Arc<Self> {
        let state = State {
            phase: if config.disabled { Phase::Disabled } else { Phase::Pending },
            live: None,
            known: None,
            offered: Arc::default(),
            prompts: vec![],
            retry: None,
            attempt: (!config.disabled).then(|| (Instant::now(), CancellationToken::new())),
            has_worked: false,
        };
        Arc::new(Self { name: name.into(), config, location, hub, state: Mutex::new(state), turn: Default::default() })
    }

    /// The name of its account, if one can have one.
    pub fn integration(&self) -> Option<String> {
        match &self.config.kind {
            Kind::Remote(remote) if remote.oauth != config::Login::Possible(false) => {
                Some(login::integration_id(&self.name, &remote.url))
            }
            _ => None,
        }
    }

    pub fn shown(&self) -> Value {
        let state = self.state.lock().unwrap();
        let status = match &state.phase {
            Phase::Pending => json!({"status": "pending"}),
            Phase::Connected => json!({"status": "connected"}),
            Phase::Disabled => json!({"status": "disabled"}),
            Phase::Failed(error) => json!({"status": "failed", "error": error}),
            Phase::Login(error) => json!({"status": "needs_auth", "error": error}),
        };
        let mut shown = json!({"name": self.name, "status": status});
        if let Some(title) = state.live.as_ref().and_then(|live| live.client.title.clone()) {
            shown["title"] = title.into();
        }
        if let Some(integration) = self.integration() {
            shown["integrationID"] = integration.into();
        }
        shown
    }

    pub fn tools(&self) -> Arc<Vec<Arc<Offered>>> {
        self.state.lock().unwrap().offered.clone()
    }

    pub fn instructions(&self) -> Option<String> {
        self.state.lock().unwrap().known.as_ref()?.instructions.clone()
    }

    pub fn prompts(&self) -> Vec<Prompt> {
        self.state.lock().unwrap().prompts.clone()
    }

    pub fn client(&self) -> Option<Arc<Client>> {
        self.state.lock().unwrap().live.as_ref().map(|live| live.client.clone())
    }

    fn announce(&self, what: &str) {
        self.hub.announce(what, &self.name, &self.location);
    }

    fn announce_lists(&self) {
        for list in [List::Tools, List::Resources, List::Prompts] {
            self.announce(list.event());
        }
    }

    /// Takes note of what the server offers. Returns whether that is something new.
    fn know(&self, known: Option<Known>) -> bool {
        let mut state = self.state.lock().unwrap();
        let tools = |known: &Option<Known>| known.as_ref().map(|known| known.tools.clone()).unwrap_or_default();
        let is_new = tools(&state.known) != tools(&known);
        if is_new {
            let direct = self.config.is_direct();
            let offer = |tool| Arc::new(Offered::new(&self.name, tool, direct));
            state.offered = Arc::new(tools(&known).into_iter().map(offer).collect());
        }
        state.known = known;
        is_new
    }

    /// The first start.
    pub async fn begin(self: Arc<Self>) {
        let _turn = self.turn.lock().await;
        if self.config.disabled || self.hub.stop.is_cancelled() {
            return;
        }
        match self.saved().await {
            Ok(Some(known)) => {
                self.know(Some(known));
                self.announce(List::Tools.event());
                // Nobody has to wait for tools that are known already.
                self.settled();
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(server = &*self.name, "cannot read the saved tools: {error:#}"),
        }
        self.start().await;
    }

    /// Whoever waits for this attempt need not wait any longer.
    fn settled(&self) {
        if let Some((_, settled)) = self.state.lock().unwrap().attempt.take() {
            settled.cancel();
        }
    }

    /// Connects. Only for whoever has the turn.
    async fn start(self: &Arc<Self>) {
        if self.client().is_some() {
            return;
        }
        self.state.lock().unwrap().phase = Phase::Pending;
        self.announce("mcp.status.changed");
        let (changed, changes) = mpsc::unbounded_channel();
        let opened = tokio::select! {
            opened = self.open(changed) => opened,
            () = self.hub.stop.cancelled() => return self.settled(),
        };
        match opened {
            Ok((client, tools)) => self.connected(Arc::new(client), tools, changes).await,
            Err(trouble) => self.failed(&trouble).await,
        }
        self.settled();
    }

    async fn open(&self, changed: mpsc::UnboundedSender<List>) -> Result<(Client, Vec<Tool>), Trouble> {
        let hub = &self.hub;
        let login = match &self.config.kind {
            Kind::Remote(remote) => login::signer(&self.name, remote, &hub.accounts, &hub.locks).await,
            Kind::Local(_) => Ok(None),
        };
        let login = login.map_err(|error| Trouble::Refused(error.to_string()))?;
        let dial = Dial {
            server: &self.config,
            directory: Path::new(&self.location.directory),
            home: &hub.home,
            http: &hub.http,
            tasks: &hub.tasks,
            handler: Handler {
                server: self.name.clone(),
                location: self.location.clone(),
                forms: hub.forms.clone(),
                changed,
                links: Arc::default(),
            },
            login: login.map(|login| AuthClient::new(hub.http.clone(), login)),
        };
        let client = Client::connect(dial).await?;
        // A server whose tools cannot be read is of no use.
        let tools = client.tools().await?;
        Ok((client, tools))
    }

    async fn connected(
        self: &Arc<Self>,
        client: Arc<Client>,
        tools: Vec<Tool>,
        changes: mpsc::UnboundedReceiver<List>,
    ) {
        let known = Known { updated: id::now(), instructions: client.instructions.clone(), tools };
        self.know(Some(known.clone()));
        let over = CancellationToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.live = Some(Live { client: client.clone(), over: over.clone() });
            (state.phase, state.retry, state.has_worked) = (Phase::Connected, None, true);
        }
        self.save(known).await;
        self.announce_lists();
        self.announce("mcp.status.changed");
        self.hub.tasks.spawn(self.clone().watch(client, over, changes));
    }

    /// Follows a connection until it ends.
    async fn watch(
        self: Arc<Self>,
        client: Arc<Client>,
        over: CancellationToken,
        mut changes: mpsc::UnboundedReceiver<List>,
    ) {
        self.refresh(&client, List::Prompts).await;
        let follow = client.follow();
        tokio::pin!(follow);
        loop {
            tokio::select! {
                () = over.cancelled() => return,
                () = self.hub.stop.cancelled() => return client.close(),
                reason = client.ended() => return self.lost(&client, &Trouble::Closed(reason)).await,
                () = &mut follow => {}
                Some(list) = changes.recv() => {
                    // Servers like to tell the same thing several times.
                    let mut lists = vec![list];
                    while let Ok(list) = changes.try_recv() {
                        if !lists.contains(&list) {
                            lists.push(list);
                        }
                    }
                    for list in lists {
                        self.refresh(&client, list).await;
                    }
                }
            }
        }
    }

    async fn refresh(&self, client: &Client, list: List) {
        let result = match list {
            List::Tools => match client.tools().await {
                Ok(tools) => {
                    let known = Known { updated: id::now(), instructions: client.instructions.clone(), tools };
                    self.know(Some(known.clone()));
                    self.save(known).await;
                    Ok(())
                }
                Err(trouble) => Err(trouble),
            },
            List::Prompts => client.prompts().await.map(|prompts| self.state.lock().unwrap().prompts = prompts),
            // They are read whenever somebody asks.
            List::Resources => Ok(()),
        };
        match result {
            Ok(()) => self.announce(list.event()),
            Err(error) => tracing::warn!(server = &*self.name, %error, ?list, "cannot read a list again"),
        }
    }

    async fn failed(&self, trouble: &Trouble) {
        tracing::warn!(server = &*self.name, error = %trouble, "a tool server cannot be used");
        let is_remote = matches!(self.config.kind, Kind::Remote(_));
        let (previous, has_worked, has_tools) = {
            let state = self.state.lock().unwrap();
            (state.retry, state.has_worked, state.known.is_some())
        };
        // A remote server that has worked before is only being restarted.
        let is_gone = matches!(trouble, Trouble::Missing(_)) && !(has_worked && is_remote);
        let failures = previous.map_or(0, |retry| retry.failures);
        let pause = match trouble {
            Trouble::Login => None,
            _ if is_gone => None,
            _ if has_tools => Some(LOST.min(Duration::from_secs(1 << failures.min(10)))),
            Trouble::Refused(_) if is_remote => None,
            _ => (failures < TRIES).then(|| Duration::from_secs(2 << (2 * failures))),
        };
        let is_new = is_gone && self.know(None);
        if is_gone {
            self.forget().await;
        }
        {
            let mut state = self.state.lock().unwrap();
            state.retry = pause.map(|pause| Retry { failures: failures + 1, at: Instant::now() + pause });
            state.phase = trouble.into();
        }
        if is_new {
            self.announce(List::Tools.event());
        }
        self.announce("mcp.status.changed");
    }

    /// The connection ended by itself. The tools stay, and the next call starts the server again.
    pub async fn lost(&self, client: &Arc<Client>, trouble: &Trouble) {
        let _turn = self.turn.lock().await;
        {
            let mut state = self.state.lock().unwrap();
            if !state.live.as_ref().is_some_and(|live| Arc::ptr_eq(&live.client, client)) {
                return;
            }
            state.phase = trouble.into();
            state.retry = (!matches!(trouble, Trouble::Login)).then(|| Retry { failures: 0, at: Instant::now() });
        }
        tracing::warn!(server = &*self.name, error = %trouble, "a tool server is gone");
        self.hang_up();
        self.announce("mcp.status.changed");
    }

    fn hang_up(&self) {
        let live = {
            let mut state = self.state.lock().unwrap();
            state.prompts.clear();
            state.live.take()
        };
        if let Some(Live { client, over }) = live {
            over.cancel();
            client.close();
            self.announce_lists();
        }
    }

    /// Starts it, or starts it again.
    pub async fn connect(self: &Arc<Self>) {
        let _turn = self.turn.lock().await;
        self.hang_up();
        {
            let mut state = self.state.lock().unwrap();
            state.retry = None;
            state.attempt = Some((Instant::now(), CancellationToken::new()));
        }
        self.start().await;
    }

    pub async fn disconnect(&self) {
        let _turn = self.turn.lock().await;
        self.hang_up();
        let is_new = self.know(None);
        {
            let mut state = self.state.lock().unwrap();
            (state.phase, state.retry) = (Phase::Disabled, None);
        }
        if is_new {
            self.announce(List::Tools.event());
        }
        self.announce("mcp.status.changed");
    }

    /// Another account is used now. The tools of the last one are none of its business.
    pub async fn switch_account(self: &Arc<Self>) {
        let _turn = self.turn.lock().await;
        if self.state.lock().unwrap().phase == Phase::Disabled {
            return;
        }
        self.hang_up();
        let known = self.saved().await.unwrap_or_default();
        if self.know(known) {
            self.announce(List::Tools.event());
        }
        self.state.lock().unwrap().retry = None;
        self.start().await;
    }

    /// It is not in the settings any more, or differently.
    pub async fn remove(&self) {
        let _turn = self.turn.lock().await;
        self.hang_up();
        self.settled();
    }

    fn is_due(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.live.is_none() && state.retry.is_some_and(|retry| retry.at <= Instant::now())
    }

    /// Tries again, if it is time for that.
    async fn revive(self: &Arc<Self>) {
        if !self.is_due() {
            return;
        }
        let _turn = self.turn.lock().await;
        // Somebody else may have done it in the meantime.
        if self.is_due() {
            self.start().await;
        }
    }

    /// Gives a server that starts for the first time a moment.
    pub async fn settle(self: &Arc<Self>) {
        let (attempt, has_tools) = {
            let state = self.state.lock().unwrap();
            (state.attempt.clone(), state.known.is_some())
        };
        if !has_tools && self.is_due() {
            let server = self.clone();
            self.hub.tasks.spawn(async move { server.revive().await });
        }
        if let Some((since, settled)) = attempt.filter(|_| !has_tools) {
            let _ = tokio::time::timeout_at(since + GRACE, settled.cancelled()).await;
        }
    }

    /// The connection, for somebody who needs it now. Otherwise the reason why there is none.
    pub async fn ready(self: &Arc<Self>) -> Result<Arc<Client>, String> {
        if let Some(client) = self.client() {
            return Ok(client);
        }
        let attempt = self.state.lock().unwrap().attempt.clone();
        if let Some((_, settled)) = attempt {
            settled.cancelled().await;
        }
        self.revive().await;
        // It may be starting just now.
        drop(self.turn.lock().await);
        self.client().ok_or_else(|| self.excuse())
    }

    fn excuse(&self) -> String {
        let name = &self.name;
        let state = self.state.lock().unwrap();
        match &state.phase {
            Phase::Failed(error) if state.retry.is_some() => {
                format!(
                    "MCP server \"{name}\" lost its connection: {error}. It reconnects on the next call; try again shortly."
                )
            }
            Phase::Failed(error) => {
                format!("MCP server \"{name}\" is not connected: {error}. Reconnect it from /mcps.")
            }
            Phase::Login(error) => {
                format!("MCP server \"{name}\" needs authentication: {error}. Sign in from /mcps.")
            }
            Phase::Disabled => format!("MCP server \"{name}\" is disabled."),
            Phase::Pending | Phase::Connected => format!("MCP server \"{name}\" is not connected."),
        }
    }

    /// Where its tools are kept: other settings or another account may bring other tools.
    fn key(&self) -> String {
        let account = self.integration().and_then(|integration| {
            let accounts = self.hub.accounts.all();
            accounts.iter().find(|account| account.integration == integration).map(|account| account.id.clone())
        });
        let folder = matches!(self.config.kind, Kind::Local(_)).then_some(&self.location.directory);
        let what = json!([self.config.kind, self.config.codemode, account, folder]);
        let digest = Sha256::digest(what.to_string());
        format!("{SAVED}{}", digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    async fn saved(&self) -> Result<Option<Known>> {
        let key = self.key();
        let read = move |db: &rusqlite::Connection| {
            let query = "SELECT value FROM kv WHERE key = ?1";
            let value: Option<Value> = db.query_row(query, [key], |row| row.get(0)).optional()?;
            Ok(value.and_then(|value| serde_json::from_value(value).ok()))
        };
        self.hub.db.read(read).await
    }

    async fn save(&self, known: Known) {
        let key = self.key();
        let save = self.hub.db.write(move |write| {
            let query = "INSERT INTO kv (key, value, time_created, time_updated) VALUES (?1, ?2, ?3, ?3)
                         ON CONFLICT (key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated";
            write.execute(query, params![key, serde_json::to_value(&known)?, id::now()])?;
            Ok(())
        });
        if let Err(error) = save.await {
            tracing::warn!(server = &*self.name, "cannot save the tools: {error:#}");
        }
    }

    async fn forget(&self) {
        let key = self.key();
        let forget = self.hub.db.write(move |write| Ok(write.execute("DELETE FROM kv WHERE key = ?1", [key])?));
        if let Err(error) = forget.await {
            tracing::warn!(server = &*self.name, "cannot forget the tools: {error:#}");
        }
    }
}

impl From<&Trouble> for Phase {
    fn from(trouble: &Trouble) -> Self {
        match trouble {
            Trouble::Login => Self::Login(trouble.to_string()),
            trouble => Self::Failed(trouble.to_string()),
        }
    }
}

/// Forgets the tools of servers that nobody has used for long.
pub async fn sweep(hub: &Hub) -> Result<()> {
    let sweep = hub.db.write(|write| {
        let query = "DELETE FROM kv WHERE instr(key, ?1) = 1 AND time_updated < ?2";
        write.execute(query, params![SAVED, id::now() - MONTH])?;
        Ok(())
    });
    sweep.await
}
