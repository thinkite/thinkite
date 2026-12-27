//! What happened on the server, told to everybody who listens.

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};

use crate::id;
use crate::project::Location;

/// A listener that falls this many events behind is cut off, so it cannot hold up the server.
const QUEUE: usize = 4096;

#[derive(Debug, Clone, Serialize)]
pub struct Event {
    pub id: String,
    pub created: i64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    pub data: Value,
    /// Only for events that belong to a stored change.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub durable: Option<Durable>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Durable {
    #[serde(rename = "aggregateID")]
    pub aggregate: String,
    pub seq: i64,
    pub version: u32,
}

impl Event {
    pub fn new(kind: impl Into<String>, data: Value) -> Self {
        Self {
            id: id::ascending("evt"),
            created: id::now(),
            kind: kind.into(),
            metadata: None,
            location: None,
            data,
            durable: None,
        }
    }

    pub fn at(self, location: Location) -> Self {
        Self { location: Some(location), ..self }
    }
}

#[derive(Debug, Clone)]
pub struct Bus(broadcast::Sender<Event>);

impl Default for Bus {
    fn default() -> Self {
        Self(broadcast::channel(QUEUE).0)
    }
}

impl Bus {
    pub fn publish(&self, event: Event) {
        // Fails only when nobody listens.
        let _ = self.0.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.subscribe()
    }

    /// Only events of these `types`, or all if there are none. Each listener has a queue of its own, so that one who
    /// wants little is not cut off because much else happens.
    pub fn follow(&self, types: Vec<String>) -> mpsc::Receiver<Event> {
        let (sender, queue) = mpsc::channel(QUEUE);
        let mut events = self.subscribe();
        tokio::spawn(async move {
            loop {
                let event = tokio::select! {
                    event = events.recv() => event,
                    () = sender.closed() => return,
                };
                // Events were lost. The listener has to connect and load everything again.
                let Ok(event) = event else { return };
                if (types.is_empty() || types.contains(&event.kind)) && sender.try_send(event).is_err() {
                    return;
                }
            }
        });
        queue
    }
}
