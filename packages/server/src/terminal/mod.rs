//! Terminals that the user opens beside a session. They end together with the server.

mod screen;

use std::ffi::OsString;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::join_all;
use indexmap::IndexMap;
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use pty_process::{OwnedReadPty, OwnedWritePty};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Child;
use tokio::sync::{broadcast, mpsc};
use tokio::time::{Instant, sleep_until, timeout};
use tokio_util::sync::CancellationToken;

use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use screen::Screen;

/// How long a shell may take to stop before it is killed.
const POLITE: Duration = Duration::from_secs(1);
/// How long we wait for the last output of a shell that has ended. Something that it left behind may go on for ever.
const LAST: Duration = Duration::from_millis(200);
/// How many pieces of output a client may be behind. It gets a new picture instead of what it missed.
const BEHIND: usize = 1024;
const LARGEST: u16 = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = "object")]
pub struct Size {
    #[serde(deserialize_with = "crate::input::positive")]
    pub cols: u16,
    #[serde(deserialize_with = "crate::input::positive")]
    pub rows: u16,
}

impl Size {
    /// What there can be without wasting memory.
    fn sane(self) -> Self {
        Self { cols: self.cols.min(LARGEST), rows: self.rows.min(LARGEST) }
    }
}

impl From<Size> for pty_process::Size {
    fn from(size: Size) -> Self {
        Self::new(size.rows, size.cols)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Info {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub pid: u32,
}

pub struct New {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub size: Size,
}

/// What a client is told, apart from output.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct State {
    pub size: Size,
    /// Whether this client can type. Only the one that came last can.
    pub controls: bool,
}

enum Order {
    Type(Bytes),
    Resize(Size),
}

#[derive(Clone)]
enum News {
    Output(Bytes),
    /// The size, or who controls.
    State,
}

struct Terminal {
    info: Info,
    now: Mutex<Now>,
    orders: mpsc::UnboundedSender<Order>,
    news: broadcast::Sender<News>,
    stop: CancellationToken,
    exit: OnceLock<Option<i32>>,
    /// Everything has been told, and `exit` is there.
    over: CancellationToken,
}

struct Now {
    screen: Screen,
    size: Size,
    /// Who watches, in the order in which they came.
    watchers: Vec<u64>,
    next: u64,
}

#[derive(Default)]
struct Open(Mutex<IndexMap<String, Arc<Terminal>>>);

pub struct Terminals {
    open: Arc<Open>,
    bus: Bus,
}

impl Open {
    fn of(&self, session: &str) -> Vec<Arc<Terminal>> {
        self.0.lock().unwrap().values().filter(|terminal| terminal.info.session == session).cloned().collect()
    }
}

impl Terminals {
    pub fn new(bus: Bus) -> Self {
        Self { open: Arc::default(), bus }
    }

    pub fn list(&self, session: &str) -> Vec<Info> {
        self.open.of(session).iter().map(|terminal| terminal.info.clone()).collect()
    }

    fn get(&self, id: &str) -> Result<Arc<Terminal>> {
        let open = self.open.0.lock().unwrap();
        open.get(id).cloned().ok_or_else(|| Error::TerminalNotFound(id.to_owned()))
    }

    pub fn check(&self, id: &str) -> Result<()> {
        self.get(id).map(drop)
    }

    pub fn create(&self, session: &str, new: New) -> Result<Info> {
        let invalid = |message, kind, field| Error::Invalid { message, kind: Some(kind), field: Some(field) };
        if !Path::new(&new.cwd).is_dir() {
            return Err(invalid(format!("cwd is not a directory: {}", new.cwd), "invalid_cwd", "cwd"));
        }
        let size = new.size.sane();
        let (child, pty) = start(&new, size)
            .map_err(|error| invalid(format!("cannot start {}: {error}", new.command), "invalid_command", "command"))?;
        let info = Info {
            id: crate::id::ascending("pty"),
            session: session.to_owned(),
            command: new.command,
            args: new.args,
            cwd: new.cwd,
            pid: child.id().unwrap_or_default(),
        };
        let (orders, wanted) = mpsc::unbounded_channel();
        let terminal = Arc::new(Terminal {
            info: info.clone(),
            now: Mutex::new(Now { screen: Screen::new(size), size, watchers: vec![], next: 0 }),
            orders,
            news: broadcast::Sender::new(BEHIND),
            stop: CancellationToken::new(),
            exit: OnceLock::new(),
            over: CancellationToken::new(),
        });
        self.open.0.lock().unwrap().insert(info.id.clone(), terminal.clone());
        self.bus.publish(Event::new("persistent-pty.added", json!({"sessionID": session, "terminal": info})));

        let (reader, writer) = pty.into_split();
        // Apart from reading, because a program that does not read what is typed may still print.
        let typing = tokio::spawn(obey(writer, wanted));
        let (open, bus) = (self.open.clone(), self.bus.clone());
        tokio::spawn(async move {
            let exit = terminal.follow(reader, child).await;
            typing.abort();
            let Info { id, session, .. } = &terminal.info;
            open.0.lock().unwrap().shift_remove(id);
            let _ = terminal.exit.set(exit);
            bus.publish(Event::new("persistent-pty.removed", json!({"sessionID": session, "ptyID": id})));
            terminal.over.cancel();
        });
        Ok(info)
    }

    pub async fn remove(&self, id: &str) -> Result<()> {
        self.get(id)?.close().await;
        Ok(())
    }

    /// Closes the terminals of a session that is gone.
    pub async fn remove_all(&self, session: &str) {
        join_all(self.open.of(session).iter().map(|terminal| terminal.close())).await;
    }

    pub async fn close(&self) {
        let all: Vec<_> = self.open.0.lock().unwrap().values().cloned().collect();
        join_all(all.iter().map(|terminal| terminal.close())).await;
    }

    pub fn watch(&self, id: &str) -> Result<Watch> {
        let terminal = self.get(id)?;
        let mut now = terminal.now.lock().unwrap();
        let me = now.next;
        now.next += 1;
        now.watchers.push(me);
        let _ = terminal.news.send(News::State);
        let news = terminal.news.subscribe();
        drop(now);
        Ok(Watch { terminal, me, news, is_drawn: false, covered: false })
    }
}

fn start(new: &New, size: Size) -> pty_process::Result<(Child, pty_process::Pty)> {
    let (pty, inside) = pty_process::open()?;
    pty.resize(size.into())?;
    let mut command = pty_process::Command::new(&new.command)
        .args(&new.args)
        .current_dir(&new.cwd)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .kill_on_drop(true);
    // Programs that the system starts, such as an app, may have none.
    if std::env::var_os("LANG").is_none() {
        command = command.env("LANG", "en_US.UTF-8");
    }
    if let Some(path) = path_with_us() {
        command = command.env("PATH", path);
    }
    Ok((command.spawn(inside)?, pty))
}

/// Lets the user call `thinkite` here, wherever the program is. One that is found already comes first.
fn path_with_us() -> Option<OsString> {
    let program = std::env::current_exe().ok()?;
    let path = std::env::var_os("PATH")?;
    let folders = std::env::split_paths(&path).chain([program.parent()?.to_owned()]);
    std::env::join_paths(folders).ok()
}

async fn obey(mut pty: OwnedWritePty, mut orders: mpsc::UnboundedReceiver<Order>) {
    while let Some(order) = orders.recv().await {
        // Both fail only when the shell is gone.
        let _ = match order {
            Order::Type(text) => pty.write_all(&text).await,
            Order::Resize(size) => pty.resize(size.into()).map_err(std::io::Error::other),
        };
    }
}

impl Terminal {
    async fn close(&self) {
        self.stop.cancel();
        self.over.cancelled().await;
    }

    /// Follows the output until the shell ends, and returns its exit code.
    async fn follow(&self, mut pty: OwnedReadPty, mut child: Child) -> Option<i32> {
        let group = child.id().and_then(|id| id.try_into().ok()).map(Pid::from_raw);
        // Fails when the whole group is gone already.
        let signal = |signal| group.map(|group| killpg(group, signal));
        let end = async {
            tokio::select! {
                status = child.wait() => return status,
                () = self.stop.cancelled() => {}
            }
            signal(Signal::SIGHUP);
            if let Ok(status) = timeout(POLITE, child.wait()).await {
                return status;
            }
            signal(Signal::SIGKILL);
            child.wait().await
        };
        tokio::pin!(end);
        let mut buffer = vec![0; 16 * 1024];
        let mut open = true;
        let mut ended = None;
        while open || ended.is_none() {
            let enough = ended.as_ref().map_or_else(Instant::now, |(_, since)| *since + LAST);
            tokio::select! {
                read = pty.read(&mut buffer), if open => match read {
                    Ok(length) if length > 0 => self.show(&buffer[..length]),
                    // Linux reports an error when nobody has the other side open any more.
                    _ => open = false,
                },
                status = &mut end, if ended.is_none() => ended = Some((status, Instant::now())),
                () = sleep_until(enough), if ended.is_some() => break,
            }
        }
        ended.and_then(|(status, _)| status.ok()?.code())
    }

    fn show(&self, output: &[u8]) {
        let mut now = self.now.lock().unwrap();
        let answers = now.screen.show(output);
        // Otherwise the terminal of the client answers.
        if now.watchers.is_empty() && !answers.is_empty() {
            let _ = self.orders.send(Order::Type(answers.into()));
        }
        let _ = self.news.send(News::Output(Bytes::copy_from_slice(output)));
    }
}

/// What a client is given next.
pub enum Next {
    /// Draws everything. This comes first, and again when that is shorter than all the news or when something is missing.
    Picture(State, Bytes),
    Output(Bytes),
    State(State),
    /// The shell has ended.
    Ended(Option<i32>),
}

/// Somebody who watches a terminal.
pub struct Watch {
    terminal: Arc<Terminal>,
    me: u64,
    news: broadcast::Receiver<News>,
    is_drawn: bool,
    /// Whether an editor or the like was in front when the last picture was drawn.
    covered: bool,
}

impl Now {
    fn state(&self, watcher: u64) -> State {
        State { size: self.size, controls: self.watchers.last() == Some(&watcher) }
    }
}

impl Watch {
    /// Can be given up at any time.
    pub async fn next(&mut self) -> Next {
        while self.is_drawn {
            let news = tokio::select! {
                biased;
                news = self.news.recv() => news,
                () = self.terminal.over.cancelled() => return Next::Ended(self.terminal.exit.get().copied().flatten()),
            };
            match news {
                // What was behind the editor can be seen again, but this client never got it.
                Ok(News::Output(_)) if self.covered && !self.terminal.now.lock().unwrap().screen.is_covered() => {
                    self.is_drawn = false;
                }
                Ok(News::Output(output)) => return Next::Output(output),
                Ok(News::State) => return Next::State(self.terminal.now.lock().unwrap().state(self.me)),
                // Too much was missed.
                Err(_) => self.is_drawn = false,
            }
        }
        let mut now = self.terminal.now.lock().unwrap();
        // The picture has everything until now, so the news go on from here.
        self.news = self.news.resubscribe();
        self.is_drawn = true;
        self.covered = now.screen.is_covered();
        Next::Picture(now.state(self.me), now.screen.picture().into())
    }

    pub fn write(&self, text: Bytes) {
        if self.terminal.now.lock().unwrap().state(self.me).controls {
            let _ = self.terminal.orders.send(Order::Type(text));
        }
    }

    pub fn resize(&self, size: Size) {
        let size = size.sane();
        let mut now = self.terminal.now.lock().unwrap();
        if now.state(self.me).controls && now.size != size {
            now.size = size;
            now.screen.resize(size);
            let _ = self.terminal.orders.send(Order::Resize(size));
            let _ = self.terminal.news.send(News::State);
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let mut now = self.terminal.now.lock().unwrap();
        now.watchers.retain(|watcher| *watcher != self.me);
        let _ = self.terminal.news.send(News::State);
    }
}
