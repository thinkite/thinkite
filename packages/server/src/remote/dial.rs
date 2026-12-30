//! Reaches the other computers of the account, the way the phone reaches this one: a request for another computer is sent
//! there as it is, and so is what comes back.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex as StdMutex, PoisonError, Weak};
use std::time::{Duration, Instant};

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
use tokio::io::{AsyncWriteExt, copy_bidirectional, join};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, OnceCell};
use tokio::time::{sleep, timeout};

use super::calls::{VERSION, Wire, framed, send};
use super::service::Trouble;
use super::{Remote, key};
use crate::error::{Error, Result};
use crate::id;
use crate::paths::setting;

/// How long the way to another computer may take to find.
const PATIENCE: Duration = Duration::from_secs(15);
/// A credential is good for ten minutes.
const RENEWAL: Duration = Duration::from_secs(8 * 60);

/// One at a time looks for the way to a computer, and the others then take the same.
#[derive(Default)]
struct Place {
    link: Weak<Link>,
    /// Kept with its time, so that asking again and again for a computer that is off does not bother the account service.
    credential: Option<(i64, String)>,
    /// When it last was out of reach: whoever asked before then has waited long enough.
    missed: Option<Instant>,
}

#[derive(Default)]
pub struct Links {
    places: StdMutex<HashMap<PublicKey, Arc<Mutex<Place>>>>,
    /// The ports of this computer that lead to those of another.
    ports: Mutex<HashMap<(String, u16), u16>>,
}

/// The connections to another computer. They end when nobody has used them for a while.
struct Link {
    endpoint: Endpoint,
    address: EndpointAddr,
    requests: Connection,
    ports: OnceCell<Connection>,
}

impl Remote {
    /// Has another computer of the account answer a request. `path` is what it is asked for there.
    pub async fn forward(
        self: &Arc<Self>,
        computer: &str,
        path: PathAndQuery,
        mut request: Request,
    ) -> Result<Response<Body>> {
        let link = self.link(computer).await?;
        let (send, recv) = link.requests.open_bi().await.map_err(|_| unreachable())?;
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

    /// The port of this computer that leads to one of another. It can have the same number, if that one is free here.
    pub async fn port(self: &Arc<Self>, computer: &str, port: u16, is_same: bool) -> Result<u16> {
        // Says at once if the computer is out of reach.
        self.link(computer).await?;
        let mut ports = self.links.ports.lock().await;
        if let Some(known) = ports.get(&(computer.to_owned(), port)) {
            return Ok(*known);
        }
        let listener = TcpListener::bind(("127.0.0.1", if is_same { port } else { 0 })).await?;
        let here = listener.local_addr()?.port();
        let (remote, computer) = (self.clone(), computer.to_owned());
        ports.insert((computer.clone(), port), here);
        tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let (remote, computer) = (remote.clone(), computer.clone());
                tokio::spawn(async move {
                    let Ok(link) = remote.link(&computer).await else { return };
                    let connect = || link.endpoint.connect(link.address.clone(), b"thinkite/tcp/1");
                    let Ok(there) = link.ports.get_or_try_init(connect).await else { return };
                    let Ok((mut send, recv)) = there.open_bi().await else { return };
                    if send.write_u16(port).await.is_ok() {
                        let _ = copy_bidirectional(&mut client, &mut join(recv, send)).await;
                    }
                });
            }
        });
        Ok(here)
    }

    /// The connection to another computer, which is made if there is none.
    async fn link(self: &Arc<Self>, computer: &str) -> Result<Arc<Link>> {
        let computer =
            key(computer).and_then(|key| PublicKey::from_bytes(&key).ok()).ok_or(Trouble::UnknownComputer)?;
        let place = {
            let mut links = self.links.places.lock().unwrap_or_else(PoisonError::into_inner);
            links.entry(computer).or_default().clone()
        };
        let asked = Instant::now();
        let mut place = place.lock().await;
        if let Some(link) = place.link.upgrade().filter(|link| link.requests.close_reason().is_none()) {
            return Ok(link);
        }
        if place.missed.is_some_and(|missed| missed > asked) {
            return Err(unreachable());
        }
        let endpoint = self.endpoint().await.ok_or(Trouble::SignedOut)?;
        let known = place.credential.take().filter(|(time, _)| id::now() - time < RENEWAL.as_millis() as i64);
        let (time, credential) = match known {
            Some(known) => known,
            None => (id::now(), self.credential(&computer).await?),
        };
        let dialed = timeout(PATIENCE, dial(&endpoint, computer, &credential)).await;
        place.missed = dialed.is_err().then(Instant::now);
        // Refused, it is not shown a second time.
        if !matches!(dialed, Ok(Err(_))) {
            place.credential = Some((time, credential));
        }
        let (wire, link) = dialed.map_err(|_| unreachable())??;
        place.link = Arc::downgrade(&link);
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
    let requests = endpoint.connect(address.clone(), b"thinkite/http/1").await.map_err(|_| unreachable())?;
    let link = Link { endpoint: endpoint.clone(), address, requests, ports: OnceCell::new() };
    Ok((wire, Arc::new(link)))
}

fn unreachable() -> Error {
    unavailable("Couldn't reach this computer. Check that it is on and online.")
}

/// An answer whose words the official client passes on to the user.
fn unavailable(message: &str) -> Error {
    Error::Invalid { message: message.to_owned(), kind: Some("computer"), field: None }
}
