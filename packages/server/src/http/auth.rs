//! Lets in only those who know the password.

use axum::Json;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::form_urlencoded;

const USER: &str = "opencode";

pub async fn password(State(app): super::State, request: Request, next: Next) -> Response {
    if super::terminal::has_ticket(&request) || request.extensions().get::<super::FromDevice>().is_some() {
        return next.run(request).await;
    }
    let wanted = format!("{USER}:{}", app.password);
    // Browsers cannot set headers for some requests, so the address may carry the login. It wins over the header.
    let query = request.uri().query().unwrap_or_default();
    let in_address = form_urlencoded::parse(query.as_bytes()).find(|(name, _)| name == "auth_token");
    let given = match &in_address {
        Some((_, token)) => Some(token.as_ref()),
        None => basic(request.headers()),
    };
    let given = given.and_then(|token| BASE64_STANDARD.decode(token).ok()).unwrap_or_default();
    // Compared as hashes and in constant time, so the time taken says nothing about the password.
    if Sha256::digest(&given).ct_eq(&Sha256::digest(wanted)).into() {
        return next.run(request).await;
    }
    let body = Json(json!({"_tag": "UnauthorizedError", "message": "Authentication required"}));
    let mut response = (StatusCode::UNAUTHORIZED, body).into_response();
    // Without this header a browser shows no login window, which requests made by a page's code do not want.
    if request.headers().get("sec-fetch-mode").is_none_or(|mode| mode == "navigate") {
        let realm = HeaderValue::from_static("Basic realm=\"Secure Area\"");
        response.headers_mut().insert(header::WWW_AUTHENTICATE, realm);
    }
    response
}

fn basic(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = headers.get(header::AUTHORIZATION)?.to_str().ok()?.split_once(' ')?;
    scheme.eq_ignore_ascii_case("basic").then_some(token.trim())
}
