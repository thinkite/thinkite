//! A connection to one tool server.

use std::error::Error as Cause;
use std::path::Path;
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use reqwest::StatusCode;
use rmcp::model::{
    CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig, ElicitationCapability, ErrorData,
    GetPromptRequestParams, GetPromptResult, Implementation, JsonObject, Prompt, ProtocolVersion,
    ReadResourceRequestParams, ReadResourceResult, RequestMetaObject, Resource, ResourceTemplate, ServerCapabilities,
    SubscriptionFilter, Tool,
};
use rmcp::service::{ClientInitializeError, ClientLifecycleMode, RunningService, serve_client_with_lifecycle};
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::transport::auth::AuthClient;
use rmcp::transport::streamable_http_client::{
    StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError,
};
use rmcp::transport::{IntoTransport, StreamableHttpClientTransport};
use rmcp::{RoleClient, ServiceError};
use tokio::time::{Instant, timeout, timeout_at};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use url::Url;

use super::ask::Handler;
use super::config::{self, Patience, Protocol, Remote};
use super::process::{self, Process};

/// The longest message a program may send, in bytes.
const MAX_LINE: usize = 16 * 1024 * 1024;
/// How long to wait before something harmless is tried again.
const AGAIN: [Duration; 2] = [Duration::from_millis(250), Duration::from_secs(1)];

/// Why a server cannot be used.
#[derive(Debug, Clone, thiserror::Error)]
pub enum Trouble {
    #[error("Unauthorized")]
    Login,
    /// There is no such program or address.
    #[error("{0}")]
    Missing(String),
    /// It answered, but would answer the same next time.
    #[error("{0}")]
    Refused(String),
    #[error("{0}")]
    Down(String),
    /// The connection is gone.
    #[error("{0}")]
    Closed(String),
    /// The server does not like this one request.
    #[error("{0}")]
    Request(String),
}

impl Trouble {
    /// Whether trying again soon may help.
    fn is_passing(error: &(dyn Cause + 'static)) -> bool {
        match status(error) {
            Some(status) => {
                matches!(status, StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS)
                    || (status.is_server_error() && status != StatusCode::NOT_IMPLEMENTED)
            }
            None => find::<reqwest::Error>(error).is_some(),
        }
    }

    fn connecting(error: &ClientInitializeError) -> Self {
        if error.is_authorization_required() || status(error) == Some(StatusCode::UNAUTHORIZED) {
            return Self::Login;
        }
        let text = explain(error);
        match status(error) {
            Some(StatusCode::NOT_FOUND | StatusCode::GONE) => Self::Missing(text),
            Some(StatusCode::FORBIDDEN) => Self::Down(text),
            _ if Self::is_passing(error) => Self::Down(text),
            _ => Self::Refused(text),
        }
    }

    fn asking(error: &ServiceError) -> Self {
        if error.is_authorization_required() || status(error) == Some(StatusCode::UNAUTHORIZED) {
            return Self::Login;
        }
        match error {
            ServiceError::TransportClosed => Self::Closed("Connection closed".to_owned()),
            ServiceError::McpError(ErrorData { message, .. }) => Self::Request(message.to_string()),
            error => Self::Request(explain(error)),
        }
    }
}

fn causes<'a>(error: &'a (dyn Cause + 'static)) -> impl Iterator<Item = &'a (dyn Cause + 'static)> {
    let mut next = Some(error);
    std::iter::from_fn(move || {
        let error = next?;
        next = error.source();
        Some(error)
    })
}

fn find<'a, T: Cause + 'static>(error: &'a (dyn Cause + 'static)) -> Option<&'a T> {
    causes(error).find_map(|error| error.downcast_ref())
}

/// The HTTP status the server refused us with.
fn status(error: &(dyn Cause + 'static)) -> Option<StatusCode> {
    match find::<StreamableHttpError<reqwest::Error>>(error)? {
        StreamableHttpError::HttpStatus(error) => StatusCode::from_u16(error.status).ok(),
        // Other statuses are only named in the text.
        StreamableHttpError::UnexpectedServerResponse(text) => text.strip_prefix("HTTP ")?.get(..3)?.parse().ok(),
        _ => None,
    }
}

/// The innermost reason says the most.
fn explain(error: &(dyn Cause + 'static)) -> String {
    match find::<ClientInitializeError>(error) {
        Some(ClientInitializeError::LegacyFallbackFailed { fallback, .. }) => explain(&**fallback),
        Some(ClientInitializeError::JsonRpcError(error)) => error.message.to_string(),
        _ => causes(error).last().map_or_else(|| error.to_string(), ToString::to_string),
    }
}

/// What the server can be reached by.
enum Line {
    Program(Process),
    /// Ends when the client leaves.
    Socket(CancellationToken),
    Http,
}

pub struct Client {
    service: RunningService<RoleClient, Handler>,
    line: Line,
    patience: Patience,
    offers: ServerCapabilities,
    pub title: Option<String>,
    pub instructions: Option<String>,
}

/// What a new connection needs.
pub struct Dial<'a> {
    pub server: &'a config::Server,
    pub directory: &'a Path,
    pub home: &'a Path,
    pub http: &'a reqwest::Client,
    pub tasks: &'a TaskTracker,
    pub handler: Handler,
    /// Signs requests, if there is an account.
    pub login: Option<AuthClient<reqwest::Client>>,
}

pub fn identity() -> ClientConfig {
    let mut ask = ElicitationCapability::default();
    ask.form = Some(Default::default());
    ask.url = Some(Default::default());
    let mut capabilities = ClientCapabilities::default();
    capabilities.roots = Some(Default::default());
    capabilities.elicitation = Some(ask);
    ClientConfig::new(capabilities, Implementation::new(env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION")))
        .with_protocol_version(ProtocolVersion::LATEST_WITH_INITIALIZE)
}

/// What to try, one after the other. The first is also right for most old servers, but some cannot cope with it.
fn ways(protocol: Protocol) -> Vec<ClientLifecycleMode> {
    let new = || vec![ProtocolVersion::V_2026_07_28];
    let old = ClientLifecycleMode::Initialize;
    match protocol {
        Protocol::Old => vec![old],
        Protocol::New => vec![ClientLifecycleMode::Discover { preferred_versions: new() }],
        Protocol::Auto => {
            vec![ClientLifecycleMode::Auto { preferred_versions: new(), legacy_version: None }, old]
        }
    }
}

type Service = RunningService<RoleClient, Handler>;

impl Client {
    fn new(service: Service, line: Line, patience: Patience) -> Self {
        let info = service.peer().peer_info();
        let clean = |text: &String| Some(text.trim().to_owned()).filter(|text| !text.is_empty());
        let name = info.as_ref().and_then(|info| info.server_info.as_ref());
        Self {
            line,
            patience,
            title: name.and_then(|name| name.title.as_ref()).and_then(clean),
            instructions: info.as_ref().and_then(|info| info.instructions.as_ref()).and_then(clean),
            offers: info.map(|info| info.capabilities.clone()).unwrap_or_default(),
            service,
        }
    }

    /// Connects to a server from the settings.
    pub async fn connect(dial: Dial<'_>) -> Result<Self, Trouble> {
        let patience = dial.server.timeout;
        let deadline = Instant::now() + patience.start();
        let connect = async {
            match &dial.server.kind {
                config::Kind::Local(server) => Self::start(&dial, server).await,
                config::Kind::Remote(server) => Self::call_up(&dial, server).await,
            }
        };
        let late = || Trouble::Down(format!("Timed out after {} ms", patience.start().as_millis()));
        let (service, line) = timeout_at(deadline, connect).await.map_err(|_| late())??;
        Ok(Self::new(service, line, patience))
    }

    /// Connects to a server inside a client that has come to us.
    pub async fn attach<E, A>(
        transport: impl IntoTransport<RoleClient, E, A>,
        gone: CancellationToken,
        handler: Handler,
    ) -> Result<Self, Trouble>
    where
        E: Cause + Send + Sync + 'static,
    {
        let patience = Patience::of_client();
        let connect = serve_client_with_lifecycle(handler, transport, ClientLifecycleMode::Initialize);
        let service = timeout(patience.start(), connect).await;
        let service = service.map_err(|_| Trouble::Down("The client did not answer".to_owned()))?;
        let service = service.map_err(|error| Trouble::connecting(&error))?;
        Ok(Self::new(service, Line::Socket(gone), patience))
    }

    async fn start(dial: &Dial<'_>, server: &config::Local) -> Result<(Service, Line), Trouble> {
        let folder = process::folder(dial.directory, dial.home, server.cwd.as_deref());
        let mut last = Trouble::Refused("MCP server command is empty".to_owned());
        for way in ways(dial.server.protocol) {
            let (process, output, input) = Process::start(server, &folder, dial.tasks).map_err(|error| {
                let program = server.command.first().map(String::as_str).unwrap_or_default();
                let text = format!("Cannot start {program}: {error}");
                match error.kind() {
                    std::io::ErrorKind::NotFound => Trouble::Missing(text),
                    _ => Trouble::Down(text),
                }
            })?;
            let transport = AsyncRwTransport::new_client(output, input).with_max_line_length(MAX_LINE);
            match serve_client_with_lifecycle(dial.handler.clone(), transport, way).await {
                Ok(service) => return Ok((service, Line::Program(process))),
                Err(error) => {
                    last = match process.reason().await {
                        Some(reason) => Trouble::Down(format!("Connection closed: {reason}")),
                        None => Trouble::connecting(&error),
                    };
                }
            }
        }
        Err(last)
    }

    async fn call_up(dial: &Dial<'_>, server: &Remote) -> Result<(Service, Line), Trouble> {
        let refuse = || Trouble::Refused(format!("Invalid MCP server URL: {}", server.url));
        let url = Url::parse(&server.url).map_err(|_| refuse())?;
        let headers = server.headers.iter().map(|(name, value)| Some((name.parse().ok()?, value.parse().ok()?)));
        let headers = headers.collect::<Option<_>>();
        let headers = headers.ok_or_else(|| Trouble::Refused("Invalid MCP server headers".to_owned()))?;
        let config = StreamableHttpClientTransportConfig::with_uri(server.url.clone()).custom_headers(headers);
        let plain = config::plain_address(&url, dial.server.codemode).map(|url| {
            let mut config = config.clone();
            config.uri = url.as_str().into();
            config
        });
        let service = match &dial.login {
            Some(login) => Self::negotiate(dial, login.clone(), plain, config).await,
            None => Self::negotiate(dial, dial.http.clone(), plain, config).await,
        };
        Ok((service?, Line::Http))
    }

    async fn negotiate(
        dial: &Dial<'_>,
        client: impl StreamableHttpClient + Sync,
        plain: Option<StreamableHttpClientTransportConfig>,
        config: StreamableHttpClientTransportConfig,
    ) -> Result<Service, Trouble> {
        let mut pauses = AGAIN.into_iter();
        loop {
            let mut result = Self::open(dial, &client, plain.as_ref().unwrap_or(&config)).await;
            if plain.is_some()
                && let Err(error) = &result
                && matches!(status(error), Some(StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND))
            {
                result = Self::open(dial, &client, &config).await;
            }
            let error = match result {
                Ok(service) => return Ok(service),
                Err(error) => error,
            };
            let trouble = Trouble::connecting(&error);
            match pauses.next() {
                Some(pause) if Trouble::is_passing(&error) => tokio::time::sleep(pause).await,
                _ => return Err(trouble),
            }
        }
    }

    #[allow(clippy::result_large_err)] // It is the error of the library.
    async fn open(
        dial: &Dial<'_>,
        client: &(impl StreamableHttpClient + Sync),
        config: &StreamableHttpClientTransportConfig,
    ) -> Result<Service, ClientInitializeError> {
        let mut last = ClientInitializeError::Cancelled;
        for way in ways(dial.server.protocol) {
            let transport = StreamableHttpClientTransport::with_client(client.clone(), config.clone());
            match serve_client_with_lifecycle(dial.handler.clone(), transport, way).await {
                Ok(service) => return Ok(service),
                Err(error) => last = error,
            }
            if matches!(Trouble::connecting(&last), Trouble::Login | Trouble::Missing(_)) {
                break;
            }
        }
        Err(last)
    }

    pub fn close(&self) {
        self.service.cancellation_token().cancel();
    }

    /// Returns when the server is gone. A remote one is only missed when it is needed.
    pub async fn ended(&self) -> String {
        match &self.line {
            Line::Program(process) => process.ended().await,
            Line::Socket(gone) => gone.cancelled().await,
            Line::Http => std::future::pending().await,
        }
        self.farewell().await
    }

    async fn farewell(&self) -> String {
        let reason = match &self.line {
            Line::Program(process) => process.reason().await,
            _ => None,
        };
        reason.map_or_else(|| "Connection closed".to_owned(), |reason| format!("Connection closed: {reason}"))
    }

    /// Asks for something that does no harm, again if it does not work at once.
    async fn list<'a, T>(
        &'a self,
        ask: impl Fn() -> BoxFuture<'a, Result<T, ServiceError>> + Send + Sync,
    ) -> Result<T, Trouble> {
        let mut pauses = AGAIN.into_iter();
        loop {
            let patience = self.patience.lists();
            let Ok(result) = timeout(patience, ask()).await else {
                return Err(Trouble::Request(format!("Request timed out after {} ms", patience.as_millis())));
            };
            let error = match result {
                Ok(list) => return Ok(list),
                Err(error) => error,
            };
            match pauses.next() {
                Some(pause) if Trouble::is_passing(&error) => tokio::time::sleep(pause).await,
                _ => return Err(self.trouble(&error).await),
            }
        }
    }

    async fn trouble(&self, error: &ServiceError) -> Trouble {
        match Trouble::asking(error) {
            Trouble::Closed(_) => Trouble::Closed(self.farewell().await),
            trouble => trouble,
        }
    }

    pub async fn tools(&self) -> Result<Vec<Tool>, Trouble> {
        match self.offers.tools {
            Some(_) => self.list(|| self.service.list_all_tools().boxed()).await,
            None => Ok(vec![]),
        }
    }

    pub async fn prompts(&self) -> Result<Vec<Prompt>, Trouble> {
        match self.offers.prompts {
            Some(_) => self.list(|| self.service.list_all_prompts().boxed()).await,
            None => Ok(vec![]),
        }
    }

    pub async fn resources(&self) -> Result<(Vec<Resource>, Vec<ResourceTemplate>), Trouble> {
        if self.offers.resources.is_none() {
            return Ok((vec![], vec![]));
        }
        let templates = async {
            // Many servers have resources but do not know this question.
            self.list(|| self.service.list_all_resource_templates().boxed()).await.unwrap_or_default()
        };
        let (resources, templates) = tokio::join!(self.list(|| self.service.list_all_resources().boxed()), templates);
        Ok((resources?, templates))
    }

    pub async fn read(&self, uri: &str) -> Result<ReadResourceResult, Trouble> {
        self.list(|| self.service.read_resource(ReadResourceRequestParams::new(uri)).boxed()).await
    }

    pub async fn prompt(&self, name: &str, arguments: JsonObject) -> Result<GetPromptResult, Trouble> {
        let ask = || {
            let question = GetPromptRequestParams::new(name);
            let question = match arguments.is_empty() {
                true => question,
                false => question.with_arguments(arguments.clone()),
            };
            self.service.get_prompt(question).boxed()
        };
        self.list(ask).await
    }

    /// Runs a tool, once and only once.
    pub async fn call(&self, tool: &str, input: JsonObject, session: &str) -> Result<CallToolResult, Trouble> {
        let mut meta = RequestMetaObject::new();
        meta.0.0.insert("ai.opencode/sessionID".to_owned(), session.into());
        let mut question = CallToolRequestParams::new(tool.to_owned()).with_arguments(input);
        question.meta = Some(meta);
        let patience = self.patience.calls();
        match timeout(patience, self.service.call_tool(question)).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(error)) => Err(self.trouble(&error).await),
            Err(_) => Err(Trouble::Request(format!("Request timed out after {} ms", patience.as_millis()))),
        }
    }

    /// Newer servers only tell about changes when asked to.
    pub async fn follow(&self) {
        let is_new = self.service.peer().peer_info().is_some_and(|info| !info.protocol_version.has_initialize());
        let mut wanted = SubscriptionFilter::default();
        wanted.tools_list_changed = self.offers.tools.as_ref().and_then(|tools| tools.list_changed);
        wanted.prompts_list_changed = self.offers.prompts.as_ref().and_then(|prompts| prompts.list_changed);
        wanted.resources_list_changed = self.offers.resources.as_ref().and_then(|resources| resources.list_changed);
        if !is_new || wanted == SubscriptionFilter::default() {
            return std::future::pending().await;
        }
        let mut pause = Duration::from_secs(1);
        loop {
            match self.service.listen(wanted.clone()).await {
                Ok(mut news) => {
                    pause = Duration::from_secs(1);
                    while let Ok(Some(notice)) = news.next().await {
                        self.service.service().notice(&notice);
                    }
                }
                Err(ServiceError::McpError(_) | ServiceError::TransportClosed) => return std::future::pending().await,
                Err(error) => tracing::info!(%error, "a tool server does not tell about changes"),
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(Duration::from_secs(60));
        }
    }
}
