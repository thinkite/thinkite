//! Talks to a tool server inside a client, over a WebSocket that the client opened.

use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use rmcp::RoleClient;
use rmcp::service::RxJsonRpcMessage;
use rmcp::transport::sink_stream::SinkStreamTransport;
use tokio::sync::mpsc;
use tokio_stream::wrappers::UnboundedReceiverStream;
use tokio_util::sync::{CancellationToken, PollSender};

use super::Place;

/// Offers the tools of the client until it leaves. One message is one frame.
pub async fn attend(mut socket: WebSocket, place: &Place, name: &str) {
    let (answer, answers) = mpsc::unbounded_channel::<RxJsonRpcMessage<RoleClient>>();
    let (ask, mut questions) = mpsc::channel(32);
    let mut answer = Some(answer);
    let gone = CancellationToken::new();
    let transport = SinkStreamTransport::new(PollSender::new(ask), UnboundedReceiverStream::new(answers));
    let attached = place.attach(name, transport, gone.clone());
    tokio::pin!(attached);
    let result = loop {
        let frame = tokio::select! {
            result = &mut attached => break result,
            Some(question) = questions.recv() => {
                let Ok(text) = serde_json::to_string::<rmcp::service::TxJsonRpcMessage<RoleClient>>(&question) else {
                    continue;
                };
                // A client that is gone is noticed below.
                let _ = socket.send(Message::text(text)).await;
                continue;
            }
            frame = socket.recv(), if answer.is_some() => frame,
        };
        let text = match frame {
            Some(Ok(Message::Text(text))) => text.to_string(),
            Some(Ok(Message::Binary(bytes))) => String::from_utf8_lossy(&bytes).into_owned(),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_)) | Err(_)) | None => {
                gone.cancel();
                answer = None;
                continue;
            }
        };
        match serde_json::from_str(&text) {
            Ok(message) => {
                if let Some(answer) = &answer {
                    // Nobody listens any more if it was just closed.
                    let _ = answer.send(message);
                }
            }
            Err(error) => tracing::warn!(name, %error, "a client sent something that is no MCP message"),
        }
    };
    let (code, reason) = match result {
        Ok(()) => (close_code::NORMAL, ""),
        Err(error) => {
            tracing::warn!(name, %error, "the tools of a client cannot be used");
            (close_code::ERROR, "attach failed")
        }
    };
    let _ = socket.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
}
