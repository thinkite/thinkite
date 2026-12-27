//! What devices do over their other connections: requests to this server, and connections to ports of this computer.

use axum::Router;
use axum::extract::Request;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler};
use tokio::io::{AsyncReadExt, copy_bidirectional, join};
use tokio::net::TcpStream;
use tokio::task::JoinSet;
use tower::util::MapRequestLayer;

use super::credential::Refusal;
use super::gate::{Gate, refuse};
use crate::http::FromDevice;

/// Serves each stream of a connection, for as long as its device may stay.
async fn serve<F>(gate: &Gate, connection: Connection, stream: impl Fn(SendStream, RecvStream) -> F)
where
    F: Future<Output = ()> + Send + 'static,
{
    let device = connection.remote_id();
    if !gate.expect(device).await {
        return refuse(&connection, Refusal::NoCredential);
    }
    // They end together with the connection.
    let mut streams = JoinSet::new();
    let work = async {
        while let Ok((send, recv)) = connection.accept_bi().await {
            streams.spawn(stream(send, recv));
            while streams.try_join_next().is_some() {}
        }
    };
    tokio::select! {
        () = work => {}
        refusal = gate.end(device) => refuse(&connection, refusal),
    }
}

/// One HTTP connection in each stream.
#[derive(Debug, Clone)]
pub struct Http {
    gate: Gate,
    router: Router,
}

impl Http {
    pub fn new(gate: Gate, router: &Router) -> Self {
        // The device has shown that it may come in, and never learns the password.
        let mark = MapRequestLayer::new(|mut request: Request| {
            request.extensions_mut().insert(FromDevice);
            request
        });
        Self { gate, router: Router::new().fallback_service(router.clone()).layer(mark) }
    }
}

impl ProtocolHandler for Http {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let stream = |send, recv| {
            let service = TowerToHyperService::new(self.router.clone());
            // Devices end their half of the stream with the request.
            let connection =
                http1::Builder::new().half_close(true).serve_connection(TokioIo::new(join(recv, send)), service);
            async move {
                if let Err(error) = connection.with_upgrades().await {
                    tracing::debug!(%error, "a device left in the middle of a request");
                }
            }
        };
        serve(&self.gate, connection, stream).await;
        Ok(())
    }
}

/// One TCP connection in each stream, which begins with the port.
#[derive(Debug, Clone)]
pub struct Tcp(pub Gate);

impl ProtocolHandler for Tcp {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        let stream = |send, mut recv: RecvStream| async move {
            let work = async {
                let port = recv.read_u16().await?;
                // Some servers listen on the IPv6 address only.
                let mut target = TcpStream::connect(("localhost", port)).await?;
                target.set_nodelay(true)?;
                copy_bidirectional(&mut join(recv, send), &mut target).await
            };
            if let Err(error) = work.await {
                tracing::debug!(%error, "a connection to a port ended");
            }
        };
        serve(&self.0, connection, stream).await;
        Ok(())
    }
}
