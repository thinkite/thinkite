//! The Chrome DevTools Protocol over one connection. Each tab has a session of its own in it.

use std::collections::HashMap;

use async_trait::async_trait;
use browse_cdp::{Cdp, CdpError, CdpEvent};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

type Answer = oneshot::Sender<Result<Value, CdpError>>;

#[derive(Clone)]
pub struct Wire {
    ask: mpsc::UnboundedSender<(Value, Option<Answer>)>,
}

impl Wire {
    /// `hear` gets every event, and `None` when the connection is over.
    pub fn over(
        mut input: impl Stream<Item = String> + Send + Unpin + 'static,
        mut output: impl Sink<String> + Send + Unpin + 'static,
        stop: CancellationToken,
        mut hear: impl FnMut(Option<CdpEvent>) + Send + 'static,
    ) -> Self {
        let (ask, mut asked) = mpsc::unbounded_channel::<(Value, Option<Answer>)>();
        tokio::spawn(async move {
            let mut waiting: HashMap<i64, Answer> = HashMap::new();
            let mut last = 0;
            loop {
                let text = tokio::select! {
                    () = stop.cancelled() => break,
                    Some((mut message, answer)) = asked.recv() => {
                        last += 1;
                        message["id"] = last.into();
                        waiting.extend(answer.map(|answer| (last, answer)));
                        if output.send(message.to_string()).await.is_err() {
                            break;
                        }
                        continue;
                    }
                    text = input.next() => text,
                };
                let Some(text) = text else { break };
                let Ok(mut message) = serde_json::from_str::<Value>(&text) else { continue };
                if let Some(id) = message["id"].as_i64() {
                    let Some(answer) = waiting.remove(&id) else { continue };
                    let _ = answer.send(match message["error"]["message"].as_str() {
                        Some(error) => Err(CdpError::from_raw(error.to_owned())),
                        None => Ok(message["result"].take()),
                    });
                } else if let Some(method) = message["method"].as_str().map(str::to_owned) {
                    let session_id = message["sessionId"].as_str().map(str::to_owned);
                    hear(Some(CdpEvent { method, params: message["params"].take(), session_id }));
                }
            }
            hear(None);
            let _ = output.close().await;
        });
        Self { ask }
    }

    pub fn is_over(&self) -> bool {
        self.ask.is_closed()
    }

    fn message(method: &str, params: Value, session: Option<&str>) -> Value {
        let mut message = json!({"method": method, "params": params});
        if let Some(session) = session {
            message["sessionId"] = session.into();
        }
        message
    }

    /// Does not wait for an answer.
    pub fn post(&self, method: &str, params: Value, session: Option<&str>) {
        let _ = self.ask.send((Self::message(method, params, session), None));
    }

    pub async fn send(&self, method: &str, params: Value, session: Option<&str>) -> Result<Value, CdpError> {
        let (answer, result) = oneshot::channel();
        let _ = self.ask.send((Self::message(method, params, session), Some(answer)));
        result.await.unwrap_or(Err(CdpError::Disconnected))
    }
}

/// The part of the connection that is about one tab.
pub struct Session {
    pub wire: Wire,
    pub id: String,
    /// Weak, so that listeners hear of the end when the tab is gone.
    pub events: broadcast::WeakSender<CdpEvent>,
}

#[async_trait]
impl Cdp for Session {
    /// A session that is given is that of a frame or a worker in the tab.
    async fn send(&self, method: &str, params: Value, session: Option<&str>) -> Result<Value, CdpError> {
        self.wire.send(method, params, Some(session.unwrap_or(&self.id))).await
    }

    fn events(&self) -> broadcast::Receiver<CdpEvent> {
        self.events.upgrade().map_or_else(|| broadcast::channel(1).1, |events| events.subscribe())
    }
}
