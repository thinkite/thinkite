//! Keeps other web sites away from the server, and lets the known ones in.

use axum::Json;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use url::Url;

pub async fn check(request: Request, next: Next) -> Response {
    let headers = request.headers().clone();
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
    let (site, mode, host) = (text("sec-fetch-site"), text("sec-fetch-mode"), text("host"));
    let origin = text("origin");
    let known = origin.as_deref().is_some_and(|origin| is_known(origin, host.as_deref()));

    let foreign = matches!(site.as_deref(), Some("cross-site" | "same-site"));
    let link = mode.as_deref() == Some("navigate");
    let upgrades = request.headers().contains_key(header::UPGRADE);
    let asks = request.method() == Method::OPTIONS && origin.is_some();
    let mut response = if asks {
        preflight(&headers)
    } else if foreign && request.uri().path().starts_with("/api") && (link || (origin.is_some() && !known)) {
        let message = "Cross-site requests to the API are not allowed";
        (StatusCode::FORBIDDEN, Json(json!({"_tag": "ForbiddenError", "message": message}))).into_response()
    } else {
        next.run(request).await
    };

    if upgrades && response.status() != StatusCode::SWITCHING_PROTOCOLS {
        // Some clients would wait for the other protocol for ever.
        response.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    let headers = response.headers_mut();
    if let Some(origin) = origin.filter(|_| known).and_then(|origin| origin.parse().ok()) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    headers.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("etag,vary"));
    vary(headers, if asks { &["origin"] } else { &["origin", "accept-encoding"] });
    response
}

/// Whether a page may open a connection that stays. Programs name no page, and may.
pub fn may_connect(headers: &HeaderMap) -> bool {
    let text = |name| headers.get(name).and_then(|value: &HeaderValue| value.to_str().ok());
    headers.get(header::ORIGIN).is_none()
        || text(header::ORIGIN).is_some_and(|origin| is_known(origin, text(header::HOST)))
}

/// Names what the answer depends on, each thing once, next to what other layers named already.
fn vary(headers: &mut HeaderMap, more: &[&str]) {
    let named = headers.get_all(header::VARY).iter().filter_map(|value| value.to_str().ok());
    let mut names: Vec<_> = named.flat_map(|value| value.split(',')).map(|name| name.trim().to_lowercase()).collect();
    names.extend(more.iter().map(|&name| name.to_owned()));
    names.sort();
    names.dedup();
    if let Ok(value) = names.join(", ").parse() {
        headers.insert(header::VARY, value);
    }
}

/// Answers a browser that asks what it may send.
fn preflight(request: &HeaderMap) -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    let headers = response.headers_mut();
    let methods = HeaderValue::from_static("GET, HEAD, PUT, PATCH, POST, DELETE");
    headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, methods);
    if let Some(wanted) = request.get(header::ACCESS_CONTROL_REQUEST_HEADERS) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, wanted.clone());
    }
    headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    headers.insert(header::VARY, HeaderValue::from_static("Access-Control-Request-Headers"));
    response
}

/// Pages from this computer, the desktop apps, opencode's own site, and pages this server delivered itself.
fn is_known(origin: &str, host: Option<&str>) -> bool {
    let Ok(url) = Url::parse(origin) else { return false };
    let name = url.host_str().unwrap_or_default();
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    match url.scheme() {
        "oc" => name.starts_with("renderer"),
        "tauri" => name == "localhost",
        "http" if matches!(name, "localhost" | "127.0.0.1") => true,
        "http" | "https" if name == "tauri.localhost" => true,
        "https" if port.is_empty() && (name == "opencode.ai" || name.ends_with(".opencode.ai")) => true,
        "http" | "https" => host.is_some_and(|host| host.eq_ignore_ascii_case(&format!("{name}{port}"))),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_sites() {
        for origin in [
            "http://localhost:3000",
            "http://127.0.0.1",
            "tauri://localhost",
            "https://app.opencode.ai",
            "https://opencode.ai",
        ] {
            assert!(is_known(origin, None), "{origin}");
        }
        for origin in [
            "https://example.com",
            "http://localhost.example.com",
            "https://opencode.ai.example.com",
            "https://notopencode.ai",
            "null",
        ] {
            assert!(!is_known(origin, Some("127.0.0.1:4096")), "{origin}");
        }
        assert!(is_known("https://my.server:8443", Some("my.server:8443")));
    }
}
