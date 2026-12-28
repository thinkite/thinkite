//! The HTTP interface. Paths, bodies and errors are those of opencode.

mod account;
mod auth;
mod config;
mod conversation;
mod etag;
mod export;
mod files;
mod history;
mod input;
mod mcp;
mod place;
mod remote;
mod server;
mod session;
mod sharing;
mod sites;
mod terminal;
mod vcs;

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::http::header::CACHE_CONTROL;
use axum::http::{Extensions, HeaderMap, Method, StatusCode, Uri, Version};
use axum::middleware::{from_fn, from_fn_with_state};
use axum::routing::{delete, get, patch, post, put};
use tokio_util::sync::CancellationToken;
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{DefaultPredicate, Predicate, SizeAbove};

use self::terminal::Tickets;
use crate::config::Config;
use crate::event::Bus;
use crate::find::Finder;
use crate::remote::Remote;
use crate::run::Engine;
use crate::session::Sessions;
use crate::sharing::Sharing;

pub struct App {
    pub version: &'static str,
    pub password: String,
    /// The folder a request means when it names none.
    pub here: PathBuf,
    pub tmp: PathBuf,
    pub address: String,
    pub bus: Bus,
    pub config: Arc<Config>,
    pub lists: Arc<crate::lists::Lists>,
    pub sessions: Arc<Sessions>,
    pub engine: Arc<Engine>,
    pub finder: Finder,
    pub tickets: Tickets,
    pub remote: Arc<Remote>,
    pub sharing: Arc<Sharing>,
    pub branches: Arc<crate::vcs::Watch>,
    /// Ends the open event feeds when the server stops.
    pub stop: CancellationToken,
}

/// Marks a request of a device that was let in, which knows no password.
#[derive(Clone)]
pub struct FromDevice;

type State = axum::extract::State<Arc<App>>;

/// Smaller answers are not worth the trouble of packing them.
const WORTH_IT: SizeAbove = SizeAbove::new(1024);

/// Some answers have to arrive byte for byte.
fn may_change(_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions) -> bool {
    let rules = headers.get(CACHE_CONTROL).and_then(|rules| rules.to_str().ok());
    !rules.is_some_and(|rules| rules.contains("no-transform"))
}

pub fn router(app: Arc<App>) -> Router {
    let not_found = async |method: Method, uri: Uri| {
        tracing::debug!(%method, path = uri.path(), "a client asked for something that does not exist");
        StatusCode::NOT_FOUND
    };
    // Clients ask for these all the time, and they hardly ever change.
    let steady = Router::new()
        .route("/api/config", get(config::read))
        .route("/api/config/shell", get(config::shells))
        .route("/api/model", get(account::models))
        .route("/api/provider", get(account::providers))
        .route("/api/agent", get(place::agents))
        .route("/api/skill", get(place::skills))
        .route("/api/project", get(place::projects))
        .route("/api/location", get(place::here))
        .layer(from_fn(etag::unchanged));
    let router = Router::new();
    #[cfg(feature = "pauses")]
    let router = router.merge(crate::pause::router());
    router
        .merge(steady)
        .route("/api/experimental/config", patch(config::update))
        .route(
            "/api/experimental/provider/{item}",
            get(account::saved_provider).put(account::save_provider).delete(account::remove_provider),
        )
        .route("/api/info", get(server::info))
        .route("/api/event", get(server::events))
        .route("/api/session", get(session::list).post(session::create))
        .route("/api/session/active", get(conversation::active))
        .route("/api/experimental/session/import", post(session::import))
        .route("/api/experimental/session/stats", get(session::stats))
        .route("/api/session/{id}", get(session::read).patch(session::update).delete(session::delete))
        .route("/api/session/{id}/agent", post(session::agent))
        .route("/api/session/{id}/model", post(session::model))
        .route("/api/session/{id}/view", post(session::view))
        .route("/api/session/{id}/prompt", post(conversation::prompt))
        .route("/api/session/{id}/command", post(conversation::command))
        .route("/api/session/{id}/shell", post(conversation::shell))
        .route("/api/session/{id}/background", post(conversation::background))
        .route("/api/session/{id}/synthetic", post(conversation::synthetic))
        .route("/api/session/{id}/environment", put(conversation::environment))
        .route("/api/experimental/job", get(place::jobs))
        .route("/api/experimental/job/{item}/cancel", post(place::cancel_job))
        .route("/api/session/{id}/interrupt", post(conversation::interrupt))
        .route("/api/experimental/session/{id}/wait", post(conversation::wait))
        .route("/api/session/{id}/message", get(conversation::messages))
        .route("/api/experimental/session/{id}/export", get(export::export))
        .route("/api/session/{id}/message/{item}", get(conversation::message))
        .route("/api/session/{id}/context", get(conversation::context))
        .route("/api/session/{id}/fork", post(history::fork))
        .route("/api/session/{id}/move", post(history::relocate))
        .route("/api/session/{id}/compact", post(history::compact))
        .route("/api/session/{id}/revert", delete(history::unstage))
        .route("/api/session/{id}/revert/stage", post(history::stage))
        .route("/api/session/{id}/revert/commit", post(history::commit))
        .route("/api/session/{id}/diff", get(history::diff))
        .route("/api/session/{id}/generate", post(history::generate))
        .route("/api/experimental/session/{id}/instructions/entries", get(history::entries))
        .route(
            "/api/experimental/session/{id}/instructions/entries/{item}",
            put(history::put_entry).delete(history::remove_entry),
        )
        .route("/api/session/{id}/inbox", get(conversation::inbox))
        .route("/api/session/{id}/inbox/{item}", delete(conversation::withdraw).patch(conversation::redeliver))
        .route("/api/session/{id}/permission", get(conversation::permissions))
        .route("/api/session/{id}/permission/{item}", get(conversation::permission))
        .route("/api/session/{id}/permission/{item}/reply", post(conversation::reply))
        .route("/api/session/{id}/form", get(conversation::forms).post(conversation::create_form))
        .route("/api/session/{id}/form/{item}", get(conversation::form).delete(conversation::dismiss_form))
        .route("/api/session/{id}/form/{item}/reply", post(conversation::answer_form))
        .route("/api/fs/list", get(files::list))
        .route("/api/fs/find", get(vcs::find))
        .route("/api/vcs", get(vcs::info))
        .route("/api/vcs/base", get(vcs::base))
        .route("/api/vcs/status", get(vcs::status))
        .route("/api/vcs/branch", get(vcs::branches))
        .route("/api/experimental/vcs/event", get(vcs::changes))
        .route("/api/vcs/diff", get(vcs::diff))
        .route(files::READ, get(files::read))
        .route(&format!("{}{{*path}}", files::READ), get(files::read))
        .route("/api/permission/request", get(place::requests))
        .route("/api/form", get(place::forms))
        .route("/api/permission/saved", get(place::saved))
        .route("/api/permission/saved/{item}", patch(place::change_saved).delete(place::remove_saved))
        .route("/api/agent/{item}", get(place::agent))
        .route("/api/model/default", get(account::usual_model))
        .route("/api/provider/{item}", get(account::provider))
        .route("/api/credential/{item}", delete(account::remove))
        .route("/api/command", get(place::commands))
        .route("/api/websearch", post(account::search))
        .route("/api/websearch/provider", get(account::search_providers))
        .route("/api/plugin", get(place::plugins))
        .route("/api/plugin/check", post(place::check_plugins))
        .route("/api/integration", get(account::integrations))
        .route("/api/integration/{item}", get(account::one_integration))
        .route("/api/integration/{item}/connect/key", post(account::connect_key))
        .route("/api/integration/{item}/connect/oauth", post(account::connect_oauth))
        .route(
            "/api/integration/{item}/connect/oauth/{attempt}",
            get(account::oauth_attempt).delete(account::cancel_oauth),
        )
        .route("/api/integration/{item}/connect/oauth/{attempt}/complete", post(account::complete_oauth))
        .route("/api/mcp", get(mcp::list))
        .route("/api/mcp/resource", get(mcp::resources))
        .route("/api/experimental/mcp/{item}", patch(mcp::switch))
        .route("/api/experimental/mcp/{item}/connect", post(mcp::connect))
        .route("/api/experimental/mcp/{item}/disconnect", post(mcp::disconnect))
        .route("/api/experimental/client-mcp", get(mcp::client))
        .route("/api/experimental/session/{id}/terminal", get(terminal::list).post(terminal::create))
        .route("/api/experimental/persistent-pty/{item}", delete(terminal::remove))
        .route("/api/experimental/persistent-pty/{item}/connect-token", post(terminal::ticket))
        .route("/api/experimental/persistent-pty/{item}/connect", get(terminal::connect))
        .route("/api/experimental/server", get(place::hosted))
        .route("/api/experimental/server/{item}", delete(place::end_hosted))
        .route("/api/experimental/remote", get(remote::status))
        .route("/api/experimental/remote/proof", post(remote::prove))
        .route("/api/experimental/circle", get(sharing::view).put(sharing::sign_in).delete(sharing::sign_out))
        .route("/api/experimental/circle/mail", post(sharing::mail_code))
        .route("/api/experimental/circle/device", get(sharing::devices))
        .route("/api/experimental/circle/device/{item}", delete(sharing::remove))
        .route("/api/experimental/circle/code", post(sharing::new_code))
        .route("/api/experimental/circle/provider", post(sharing::share))
        .route("/api/experimental/circle/sync", post(sharing::sync))
        .route("/api/experimental/circle/push", put(sharing::set_push_address))
        .route("/api/experimental/circle/approve", post(sharing::approve))
        .route("/api/experimental/circle/start-over", post(sharing::start_over))
        .route("/api/experimental/circle/start-over/mail", post(sharing::mail_start_over))
        .route("/api/shell", get(place::shells).post(place::start_shell))
        .route("/api/shell/{item}", get(place::shell).delete(place::remove_shell))
        .route("/api/shell/{item}/output", get(place::output))
        .fallback(not_found)
        .method_not_allowed_fallback(not_found)
        // From here on, each layer runs before the ones above it.
        .layer(from_fn_with_state(app.clone(), auth::password))
        .layer(CompressionLayer::new().compress_when(DefaultPredicate::new().and(WORTH_IT).and(may_change)))
        .layer(from_fn(sites::check))
        .with_state(app)
}
