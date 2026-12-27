use std::convert::Infallible;
use std::time::Duration;

use axum::Json;
use axum::extract::{RawQuery, State};
use axum::http::header;
use axum::response::sse::{Event as Frame, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::{StreamExt, future, stream};
use serde_json::{Value, json};
use tokio_stream::wrappers::ReceiverStream;
use url::form_urlencoded;
use uuid::Uuid;

use crate::id;

pub async fn info(State(app): super::State) -> Json<Value> {
    Json(json!({
        "version": app.version,
        "pid": std::process::id(),
        "hostname": gethostname::gethostname().to_string_lossy(),
        "urls": [app.address],
        "paths": {"tmp": app.tmp},
        "capabilities": {"persistentPty": true},
    }))
}

/// Everything that happens from now on, or only the wanted `types`.
pub async fn events(State(app): super::State, RawQuery(query): RawQuery) -> Response {
    let query = query.unwrap_or_default();
    let types: Vec<_> = form_urlencoded::parse(query.as_bytes())
        .filter(|(name, _)| name == "types")
        .map(|(_, kind)| kind.into_owned())
        .collect();
    let hello = json!({"id": id::ascending("evt"), "type": "server.connected", "data": {"stream": Uuid::new_v4()}});
    let hello = [Frame::default().comment("heartbeat"), Frame::default().data(hello.to_string())];
    let events = ReceiverStream::new(app.bus.follow(types))
        .filter_map(|event| future::ready(Frame::default().json_data(event).ok()));
    let feed = stream::iter(hello).chain(events).map(Ok::<_, Infallible>);
    let feed = feed.take_until(app.stop.clone().cancelled_owned());
    let beat = KeepAlive::new().interval(Duration::from_secs(15)).text("heartbeat");
    let headers = [
        (header::CACHE_CONTROL.as_str(), "no-cache, no-transform"),
        ("x-accel-buffering", "no"),
        ("x-content-type-options", "nosniff"),
    ];
    (headers, Sse::new(feed).keep_alive(beat)).into_response()
}
