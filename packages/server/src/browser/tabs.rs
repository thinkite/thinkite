//! A browser and its tabs: one that belongs to the agent, or the one that the user works in.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, ensure};
use async_trait::async_trait;
use browse_cdp::{CdpEvent, CdpTabDriver};
use browse_core::{GuardedTabDriver, TabDriver, TabId, TabInfo, TabOptions, TabPolicy, TabState};
use command_fds::{CommandFdExt, FdMapping};
use futures_util::{SinkExt, StreamExt, future, sink, stream};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::pipe;
use tokio::sync::broadcast;
use tokio::time::timeout;
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_util::sync::{CancellationToken, DropGuard};
use url::{Host, Url};

use super::wire::{Session, Wire};

const START: Duration = Duration::from_secs(15);
/// Pictures of long pages are large.
const MAX_MESSAGE: usize = 256 << 20;
/// What the model calls the browser of the user.
pub const USER: &str = "user";

/// The program with all its helpers. They end when this is dropped.
struct Program {
    group: Option<Pid>,
    profile: PathBuf,
}

impl Drop for Program {
    fn drop(&mut self) {
        // Fails when it is gone already.
        let _ = self.group.map(|group| killpg(group, Signal::SIGKILL));
        let _ = std::fs::remove_dir_all(&self.profile);
    }
}

pub struct Tab {
    session: String,
    target: String,
    opener: Option<TabId>,
    events: broadcast::Sender<CdpEvent>,
    pub driver: Arc<dyn TabDriver>,
    pub state: Arc<TabState>,
    focus: Mutex<Weak<Focus>>,
}

/// While there is one, the page takes itself for the one in front.
pub struct Focus {
    wire: Wire,
    session: String,
}

impl Focus {
    fn set(&self, enabled: bool) {
        self.wire.post("Emulation.setFocusEmulationEnabled", json!({"enabled": enabled}), Some(&self.session));
    }
}

impl Drop for Focus {
    fn drop(&mut self) {
        self.set(false);
    }
}

pub struct Tabs {
    wire: Wire,
    /// The next number of a tab. No two browsers have the same.
    next: Arc<AtomicI64>,
    open: Mutex<BTreeMap<TabId, Arc<Tab>>>,
    /// The tabs of the sessions that frames and workers have.
    parts: Mutex<HashMap<String, TabId>>,
    program: Option<Program>,
    _end: DropGuard,
}

impl Tabs {
    /// Starts a browser for the agent.
    pub async fn start(program: &Path, next: Arc<AtomicI64>) -> Result<Arc<Self>> {
        let profile = std::env::temp_dir().join(format!("thinkite-browser-{}", uuid::Uuid::new_v4()));
        // Over pipes, so that nobody else can connect, and it ends when the server does, however that ends.
        let (ask, its_input) = pipe::pipe()?;
        let (its_output, answers) = pipe::pipe()?;
        let (its_input, its_output) = (its_input.into_blocking_fd()?, its_output.into_blocking_fd()?);
        let mut command = std::process::Command::new(program);
        command
            .args(["--headless=new", "--remote-debugging-pipe", "--window-size=1280,800", "--hide-scrollbars"])
            .args([
                "--no-first-run",
                "--disable-background-networking",
                "--use-mock-keychain",
                "--password-store=basic",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .fd_mappings(vec![
                FdMapping { parent_fd: its_input, child_fd: 3 },
                FdMapping { parent_fd: its_output, child_fd: 4 },
            ])?;
        let mut command = tokio::process::Command::from(command);
        let mut child = command.process_group(0).spawn().with_context(|| program.display().to_string())?;
        // It holds our copies of the ends that are its own.
        drop(command);
        let group = child.id().and_then(|pid| i32::try_from(pid).ok()).map(Pid::from_raw);
        let program = Program { group, profile };
        tokio::spawn(async move { child.wait().await });

        let answers = stream::unfold(BufReader::new(answers).split(0), async |mut parts| {
            let part = parts.next_segment().await.ok()??;
            Some((String::from_utf8_lossy(&part).into_owned(), parts))
        });
        let ask = sink::unfold(ask, async |mut ask: pipe::Sender, text: String| {
            ask.write_all(text.as_bytes()).await?;
            ask.write_all(&[0]).await?;
            Ok::<_, std::io::Error>(ask)
        });
        let tabs = Self::over(Box::pin(answers), Box::pin(ask), Some(program), next);
        tabs.follow().await.context("it ended at once")?;
        // The one that it starts with is not for the agent.
        tabs.open.lock().unwrap().clear();
        Ok(tabs)
    }

    /// Connects to the browser of the user, by the address that the app has for it.
    pub async fn connect(address: &str, next: Arc<AtomicI64>) -> Result<Arc<Self>> {
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = timeout(START, connect_async_with_config(address, Some(config), true)).await??;
        let (output, input) = socket.split();
        let input = input
            .take_while(|frame| future::ready(frame.is_ok()))
            .filter_map(async |frame| Some(frame.ok()?.into_text().ok()?.to_string()));
        let output =
            output.with(async |text: String| Ok::<_, tokio_tungstenite::tungstenite::Error>(Message::text(text)));
        let tabs = Self::over(Box::pin(input), Box::pin(output), None, next);
        tabs.follow().await?;
        Ok(tabs)
    }

    fn over(
        input: impl stream::Stream<Item = String> + Send + Unpin + 'static,
        output: impl futures_util::Sink<String> + Send + Unpin + 'static,
        program: Option<Program>,
        next: Arc<AtomicI64>,
    ) -> Arc<Self> {
        let stop = CancellationToken::new();
        Arc::new_cyclic(|tabs: &Weak<Self>| {
            let tabs = tabs.clone();
            let hear = move |event| {
                if let Some(tabs) = tabs.upgrade() {
                    tabs.hear(event);
                }
            };
            Self {
                wire: Wire::over(input, output, stop.clone(), hear),
                next,
                open: Mutex::default(),
                parts: Mutex::default(),
                program,
                _end: stop.drop_guard(),
            }
        })
    }

    /// From here on it tells of every tab, starting with those that are open.
    async fn follow(&self) -> Result<()> {
        let all = json!({"autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true});
        timeout(START, self.wire.send("Target.setAutoAttach", all, None)).await??;
        Ok(())
    }

    pub fn is_gone(&self) -> bool {
        self.wire.is_over()
    }

    pub fn is_user(&self) -> bool {
        self.program.is_none()
    }

    fn hear(&self, event: Option<CdpEvent>) {
        let Some(mut event) = event else {
            self.open.lock().unwrap().clear();
            return;
        };
        let its_session = event.params["sessionId"].as_str();
        let (is_new, is_over) =
            (event.method == "Target.attachedToTarget", event.method == "Target.detachedFromTarget");
        let Some(session) = &event.session_id else {
            if is_new && event.params["targetInfo"]["type"] == "page" {
                self.add(its_session.unwrap_or_default(), &event.params["targetInfo"]);
            } else if is_over {
                self.open.lock().unwrap().retain(|_, tab| Some(&*tab.session) != its_session);
            }
            return;
        };
        let mut parts = self.parts.lock().unwrap();
        let open = self.open.lock().unwrap();
        let own = open.iter().find(|(_, tab)| tab.session == *session).map(|(id, _)| *id);
        let Some((id, tab)) = own.or(parts.get(session).copied()).and_then(|id| Some((id, open.get(&id)?))) else {
            return;
        };
        if let Some(part) = its_session.filter(|_| is_new) {
            parts.insert(part.to_owned(), id);
        } else if let Some(part) = its_session.filter(|_| is_over) {
            parts.remove(part);
        }
        if own.is_some() {
            event.session_id = None;
        }
        let _ = tab.events.send(event);
    }

    fn add(&self, session: &str, info: &Value) {
        let (events, _) = broadcast::channel(8192);
        let page = Session { wire: self.wire.clone(), id: session.to_owned(), events: events.downgrade() };
        let mut driver: Arc<dyn TabDriver> = CdpTabDriver::new(Arc::new(page));
        if !self.is_user() {
            driver = GuardedTabDriver::new(driver, Arc::new(Near));
            // Chrome stops the animations of a page that nobody looks at.
            self.wire.post("Emulation.setFocusEmulationEnabled", json!({"enabled": true}), Some(session));
        }
        let mut open = self.open.lock().unwrap();
        let opener = open.iter().find(|(_, tab)| info["openerId"] == *tab.target).map(|(id, _)| *id);
        let tab = Tab {
            session: session.to_owned(),
            target: info["targetId"].as_str().unwrap_or_default().to_owned(),
            opener,
            events,
            driver,
            state: Arc::default(),
            focus: Mutex::default(),
        };
        open.insert(self.next.fetch_add(1, Ordering::Relaxed), Arc::new(tab));
    }

    pub fn find(&self, id: TabId) -> Option<Arc<Tab>> {
        self.open.lock().unwrap().get(&id).cloned()
    }

    /// Keeps the page awake for as long as somebody has what this returns.
    pub fn focus(&self, tab: &Tab) -> Arc<Focus> {
        let mut focus = tab.focus.lock().unwrap();
        focus.upgrade().unwrap_or_else(|| {
            let new = Arc::new(Focus { wire: self.wire.clone(), session: tab.session.clone() });
            new.set(true);
            *focus = Arc::downgrade(&new);
            new
        })
    }

    fn about(&self, id: TabId, tab: &Tab) -> TabInfo {
        let options = TabOptions { browser: self.is_user().then(|| USER.to_owned()), ..TabOptions::default() };
        TabInfo { opener: tab.opener, options, ..TabInfo::simple(id) }
    }

    /// Opens an empty tab.
    pub async fn open(&self) -> Result<TabInfo> {
        let answer = self.wire.send("Target.createTarget", json!({"url": "about:blank"}), None).await?;
        // The browser has told of it before it answers.
        let open = self.open.lock().unwrap();
        let new = open.iter().find(|(_, tab)| answer["targetId"] == *tab.target);
        new.map(|(id, tab)| self.about(*id, tab)).context("the new tab is gone")
    }

    pub async fn list(&self) -> Result<Vec<TabInfo>> {
        let targets = self.wire.send("Target.getTargets", json!({}), None).await?;
        let open = self.open.lock().unwrap();
        let of = |(id, tab): (&TabId, &Arc<Tab>)| {
            let mut targets = targets["targetInfos"].as_array()?.iter();
            let info = targets.find(|info| info["targetId"] == *tab.target)?;
            let text = |key: &str| info[key].as_str().unwrap_or_default().to_owned();
            Some(TabInfo { url: text("url"), title: text("title"), ..self.about(*id, tab) })
        };
        Ok(open.iter().filter_map(of).collect())
    }

    pub async fn close(&self, tab: &Tab) -> Result<()> {
        self.wire.send("Target.closeTarget", json!({"targetId": tab.target}), None).await?;
        Ok(())
    }
}

/// The agent's browser is for what one builds. It is young, so it stays away from the web.
struct Near;

#[async_trait]
impl TabPolicy for Near {
    async fn check_navigation(&self, url: &str) -> Result<(), String> {
        let is_near = Url::parse(url).is_ok_and(|url| is_near(&url));
        is_near.then_some(()).ok_or_else(|| {
            format!(
                "Your own browser only opens pages of this computer and its network, not {url}. To read a page of the \
                 web, use `webfetch`. If the task needs the user's login or the user asked for it, open the page with \
                 `browser: \"user\"`."
            )
        })
    }
}

fn is_near(url: &Url) -> bool {
    match url.host() {
        // Files, and pages without an address.
        None => true,
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_unspecified(),
        Some(Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Some(Host::Domain(name)) => {
            let last = name.trim_end_matches('.').rsplit('.').next();
            !name.contains('.') || matches!(last, Some("localhost" | "local" | "test"))
        }
    }
}

/// Where the app says how one reaches the browser of the user. There is no file if the app does not run.
pub fn address(file: &Path) -> Result<String> {
    let link = std::fs::read(file).ok().and_then(|text| serde_json::from_slice::<Value>(&text).ok());
    let link = link.ok_or_else(|| anyhow!(NOT_CONNECTED))?;
    ensure!(
        link["allowed"] != false,
        "The user does not let agents use their browser: they turned it off in Thinkite's settings. Open the page \
         without `browser`, or ask them."
    );
    link["address"].as_str().map(str::to_owned).context(NOT_CONNECTED)
}

pub const NOT_CONNECTED: &str = "The user's browser is not connected. If the task does not need their login, open the \
    page again without `browser`. Otherwise ask them to open Thinkite, and Chrome or Edge with the Thinkite extension: \
    https://thinkite.dev/extension";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_near() {
        let near = |url: &str| is_near(&Url::parse(url).unwrap());
        for url in [
            "http://localhost:5173/a",
            "http://app.localhost",
            "http://127.0.0.1:3000",
            "http://[::1]:80",
            "http://192.168.1.4",
            "http://nas",
            "http://shop.test",
            "file:///tmp/a.html",
            "about:blank",
            "data:text/html,a",
        ] {
            assert!(near(url), "{url}");
        }
        for url in [
            "https://example.com",
            "http://1.1.1.1",
            "http://169.254.169.254",
            "https://localhost.example.com",
            "https://test.dev",
        ] {
            assert!(!near(url), "{url}");
        }
    }
}
