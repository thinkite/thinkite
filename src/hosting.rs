//! Web pages and APIs on this computer that the agent shows to the user. Clients list them, and open them by their port.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::event::{Bus, Event};
use crate::id;
use crate::project::Location;
use crate::shell::{Running, Status};

/// Something on this computer answers much faster, or not at all.
const ANSWER: Duration = Duration::from_millis(500);

/// Whether something listens on this port of this computer.
pub async fn answers(port: u16) -> bool {
    timeout(ANSWER, TcpStream::connect(("localhost", port))).await.is_ok_and(|connection| connection.is_ok())
}

#[derive(Clone)]
pub struct Hosted {
    pub id: String,
    /// Unique in its folder.
    pub name: String,
    pub port: u16,
    pub location: Location,
    pub session: String,
    pub started: i64,
    /// What runs it, unless it ran already.
    pub command: Option<Running>,
}

/// How it looks to clients.
#[serde_with::skip_serializing_none]
#[derive(Serialize)]
struct Shown<'a> {
    id: &'a str,
    name: &'a str,
    port: u16,
    directory: &'a str,
    #[serde(rename = "sessionID")]
    session: &'a str,
    status: Status,
    command: Option<String>,
    exit: Option<i32>,
    time: Value,
}

impl Hosted {
    pub fn new(name: String, port: u16, location: Location, session: String, command: Option<Running>) -> Self {
        Self { id: id::ascending("srv"), name, port, location, session, started: id::now(), command }
    }

    pub fn runs(&self) -> Option<&Running> {
        self.command.as_ref().filter(|command| command.info().status == Status::Running)
    }

    async fn shown(&self) -> Value {
        let info = self.command.as_ref().map(Running::info);
        let status = match &info {
            Some(info) => info.status,
            None if answers(self.port).await => Status::Running,
            None => Status::Exited,
        };
        let mut time = json!({"started": self.started});
        if let Some(completed) = info.as_ref().and_then(|info| info.time.completed) {
            time["completed"] = completed.into();
        }
        let shown = Shown {
            id: &self.id,
            name: &self.name,
            port: self.port,
            directory: &self.location.directory,
            session: &self.session,
            status,
            exit: info.as_ref().and_then(|info| info.exit),
            command: info.map(|info| info.command),
            time,
        };
        serde_json::to_value(shown).unwrap_or_default()
    }
}

pub struct Hosting {
    bus: Bus,
    all: Mutex<Vec<Hosted>>,
    has_viewers: AtomicBool,
}

impl Hosting {
    pub fn new(bus: Bus) -> Arc<Self> {
        Arc::new(Self { bus, all: Mutex::default(), has_viewers: AtomicBool::new(false) })
    }

    /// There are clients that show pages. Without them the agent does not get the tool.
    pub fn open(&self) {
        self.has_viewers.store(true, Ordering::Relaxed);
    }

    pub fn is_open(&self) -> bool {
        self.has_viewers.load(Ordering::Relaxed)
    }

    pub fn find(&self, location: &Location, name: &str) -> Option<Hosted> {
        let all = self.all.lock().unwrap();
        all.iter().find(|one| one.location == *location && one.name == name).cloned()
    }

    /// Takes the place of the one with the same name.
    pub fn put(self: &Arc<Self>, new: Hosted) {
        {
            let mut all = self.all.lock().unwrap();
            all.retain(|one| one.location != new.location || one.name != new.name);
            all.push(new.clone());
        }
        self.changed(&new.location);
        if let Some(command) = new.command {
            let hosting = self.clone();
            tokio::spawn(async move {
                command.finished().await;
                hosting.changed(&new.location);
            });
        }
    }

    fn changed(&self, location: &Location) {
        self.bus.publish(Event::new("server.updated", json!({})).at(location.clone()));
    }

    /// Those of all folders, oldest first.
    pub async fn list(&self) -> Vec<Value> {
        let all = self.all.lock().unwrap().clone();
        join_all(all.iter().map(Hosted::shown)).await
    }

    /// Stops the command. One that does not run, or that somebody else started, is no longer shown.
    pub fn end(&self, id: &str) {
        let location = {
            let mut all = self.all.lock().unwrap();
            let Some(place) = all.iter().position(|one| one.id == id) else { return };
            if let Some(command) = all[place].runs() {
                return command.stop();
            }
            all.remove(place).location
        };
        self.changed(&location);
    }
}
