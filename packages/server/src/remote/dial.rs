//! Reaches the other computers of the account, the way the phone reaches this one: a request for another computer is sent
//! there as it is, and so is what comes back.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex as StdMutex, PoisonError, Weak};
use std::time::Duration;

use axum::body::Body;
use axum::extract::Request;
use axum::http::uri::PathAndQuery;
use axum::http::{HeaderValue, Response, StatusCode, Uri, header};
use futures_util::StreamExt;
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use iroh::endpoint::{Connection, Endpoint};
use iroh::{EndpointAddr, PublicKey};
use serde_json::{Value, json};
use tokio::io::{copy_bidirectional, join};
use tokio::sync::Mutex;
use tokio::time::{sleep, timeout};

use super::calls::{VERSION, Wire, framed, send};
use super::service::Trouble;
use super::{Remote, key};
use crate::error::{Error, Result};
use crate::paths::setting;

/// How long the way to another computer may take to find.
const PATIENCE: Duration = Duration::from_secs(15);
/// A credential is good for ten minutes.
const RENEWAL: Duration = Duration::from_secs(8 * 60);

/// One at a time looks for the way to a computer, and the others then take the same.
type Place = Arc<Mutex<Weak<Link>>>;

#[derive(Default)]
pub struct Links(StdMutex<HashMap<PublicKey, Place>>);

/// The connection for requests to another computer. It ends when nobody has used it for a while.
struct Link(Connection);

impl Remote {
    /// Has another computer of the account answer a request. `path` is what it is asked for there.
    pub async fn forward(
        self: &Arc<Self>,
        computer: &str,
        path: PathAndQuery,
        mut request: Request,
    ) -> Result<Response<Body>> {
        let link = self.link(computer).await?;
        let (send, recv) = link.0.open_bi().await.map_err(|_| unreachable())?;
        let handshake = http1::handshake::<_, Body>(TokioIo::new(join(recv, send)));
        let (mut sender, connection) = handshake.await.map_err(|_| unreachable())?;
        tokio::spawn(connection.with_upgrades());

        *request.uri_mut() = Uri::from(path);
        // Who asks here, and from which page, is nobody's business there.
        let headers = request.headers_mut();
        for name in
            ["authorization", "cookie", "origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"]
        {
            headers.remove(name);
        }
        headers.insert(header::HOST, HeaderValue::from_static("thinkite"));

        let here = hyper::upgrade::on(&mut request);
        let mut response = sender.send_request(request).await.map_err(|_| unreachable())?;
        if response.status() == StatusCode::SWITCHING_PROTOCOLS {
            let there = hyper::upgrade::on(&mut response);
            tokio::spawn(async move {
                if let (Ok(here), Ok(there)) = tokio::join!(here, there) {
                    let _ = copy_bidirectional(&mut TokioIo::new(here), &mut TokioIo::new(there)).await;
                }
                drop(link);
            });
            return Ok(response.map(Body::new));
        }
        // The connection is in use until the whole answer is here, which can take hours.
        let part = move |_: &_| {
            let _ = &link;
        };
        Ok(response.map(|body| Body::from_stream(Body::new(body).into_data_stream().inspect(part))))
    }

    /// The connection to another computer, which is made if there is none.
    async fn link(self: &Arc<Self>, computer: &str) -> Result<Arc<Link>> {
        let computer =
            key(computer).and_then(|key| PublicKey::from_bytes(&key).ok()).ok_or(Trouble::UnknownComputer)?;
        let place = {
            let mut links = self.links.0.lock().unwrap_or_else(PoisonError::into_inner);
            links.entry(computer).or_default().clone()
        };
        let mut place = place.lock().await;
        if let Some(link) = place.upgrade().filter(|link| link.0.close_reason().is_none()) {
            return Ok(link);
        }
        let endpoint = self.endpoint().await.ok_or(Trouble::SignedOut)?;
        let credential = self.credential(&computer).await?;
        let dialed = timeout(PATIENCE, dial(&endpoint, computer, &credential)).await;
        let (wire, link) = dialed.map_err(|_| unreachable())??;
        *place = Arc::downgrade(&link);
        tokio::spawn(self.clone().keep(computer, wire, link.clone()));
        Ok(link)
    }

    /// Renews the credential for as long as somebody uses the connection.
    async fn keep(self: Arc<Self>, computer: PublicKey, mut wire: Wire, link: Arc<Link>) {
        loop {
            tokio::select! {
                message = wire.next() => {
                    if !matches!(message, Some(Ok(_))) {
                        return;
                    }
                }
                () = sleep(RENEWAL) => {
                    if Arc::strong_count(&link) == 1 {
                        return;
                    }
                    let Ok(credential) = self.credential(&computer).await else { return };
                    if send(&mut wire, json!({"type": "renew_credential", "credential": credential})).await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

/// Shows the other computer the credential, and opens the connection for requests.
async fn dial(endpoint: &Endpoint, computer: PublicKey, credential: &str) -> Result<(Wire, Arc<Link>)> {
    let mut address = EndpointAddr::new(computer);
    // For tests, which look nothing up.
    if let Some(known) = setting("REMOTE_LOCAL").and_then(|text| text.parse::<SocketAddr>().ok()) {
        address = address.with_ip_addr(known);
    }
    let talk = endpoint.connect(address.clone(), b"thinkite/rpc/1").await.map_err(|_| unreachable())?;
    let (sender, receiver) = talk.open_bi().await.map_err(|_| unreachable())?;
    let mut wire = framed(sender, receiver);
    let hello = json!({"type": "hello", "protocolVersion": VERSION, "credential": credential});
    send(&mut wire, hello).await.map_err(|_| unreachable())?;
    let answer = wire.next().await.and_then(|answer| answer.ok()).ok_or_else(unreachable)?;
    let answer: Value = serde_json::from_slice(&answer).unwrap_or_default();
    match (answer["type"].as_str(), answer["code"].as_str()) {
        (Some("server_info"), _) => {}
        (_, Some("incompatible_protocol")) => {
            return Err(unavailable("Thinkite is too different there. Update it on both computers."));
        }
        _ => return Err(unreachable()),
    }
    let requests = endpoint.connect(address, b"thinkite/http/1").await.map_err(|_| unreachable())?;
    Ok((wire, Arc::new(Link(requests))))
}

fn unreachable() -> Error {
    unavailable("Couldn't reach this computer. Check that it is on and online.")
}

fn unavailable(message: &str) -> Error {
    Error::Unavailable { message: message.to_owned(), service: "computer" }
}
