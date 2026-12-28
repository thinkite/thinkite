mod account;
mod agent;
mod attachment;
mod autostart;
mod changes;
mod claim;
mod command;
mod config;
mod db;
mod errand;
mod error;
mod event;
mod find;
mod form;
mod git;
mod hosting;
mod http;
mod id;
mod input;
mod job;
mod lists;
mod lock;
mod markdown;
mod mcp;
mod media;
mod model;
mod page;
mod paths;
mod pause;
mod permission;
mod project;
mod remote;
mod run;
mod script;
mod service;
mod session;
mod sharing;
mod shell;
mod skill;
mod snapshot;
mod sort;
mod switches;
mod terminal;
mod tool;
mod vcs;
mod watch;
mod websearch;

use std::env;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use clap::{Args, Parser};
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::account::store::Store;
use crate::config::Config;
use crate::db::Database;
use crate::event::Bus;
use crate::find::Finder;
use crate::http::App;
use crate::lists::Lists;
use crate::model::Models;
use crate::paths::{Paths, VERSION, setting};
use crate::project::Projects;
use crate::remote::Remote;
use crate::service::Registration;
use crate::session::Sessions;
use crate::sharing::Sharing;
use crate::watch::Watcher;
use crate::websearch::Search;

/// How long requests may take to finish once the server is told to stop.
const PATIENCE: Duration = Duration::from_secs(5);

/// A small agent server.
#[derive(Parser)]
#[command(version)]
enum Task {
    /// Run the server, until Ctrl+C. It goes on with whatever was cut off.
    Serve(Serve),
    /// Make sure that a server runs in the background which is at least as new as this program.
    Start,
    /// Stop the running server. Work that is cut off goes on with the next one.
    Stop,
    /// Give the agent one task and print what it does, without a server. `run --help` says more.
    #[command(disable_help_flag = true)]
    Run {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        rest: Vec<String>,
    },
    /// Create an account, or put the first device into one, on a web page.
    Signup,
    /// Put this computer into your account: it uses the API keys there, and your other devices can reach it. One of them lets
    /// it in.
    Login {
        /// The address of your account. Without it you are asked.
        email: Option<String>,
    },
    /// Take this computer out of your account, and turn remote control off.
    Logout,
    /// The devices that share the API keys of your account.
    Devices,
    /// Let a new device into your account, with the code that it shows.
    Approve { code: String },
    /// Whether the server runs, and whether your other devices can reach it.
    Status,
    /// See the MCP servers of the current folder, and sign in to them.
    #[command(subcommand)]
    Mcp(mcp::command::Action),
}

#[derive(Args)]
struct Serve {
    #[arg(long, default_value = "127.0.0.1")]
    hostname: String,
    #[arg(long, default_value_t = 4096)]
    port: u16,
}

#[tokio::main]
async fn main() -> Result<()> {
    let task = Task::parse();
    let level = EnvFilter::try_from_env("THINKITE_LOG").unwrap_or_else(|_| EnvFilter::new("warn"));
    tracing_subscriber::fmt().with_env_filter(level).with_writer(std::io::stderr).init();
    // Fails only if there is one already. The SDK uses the same.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let Serve { hostname, port } = match task {
        Task::Serve(serve) => serve,
        Task::Start => {
            service::start(&Paths::from_env()?.registration, VERSION, &client().no_proxy().build()?).await?;
            return Ok(());
        }
        Task::Stop => {
            let is_stopped = service::stop(&Paths::from_env()?.registration, &client().no_proxy().build()?).await?;
            println!("thinkite {}", if is_stopped { "has stopped" } else { "is not running" });
            return Ok(());
        }
        Task::Run { rest } => {
            let errand = errand::Errand::parse_from(["thinkite run".to_owned()].into_iter().chain(rest));
            let code = errand::run(errand).await.unwrap_or_else(|error| {
                eprintln!("Error: {error:#}");
                1
            });
            std::process::exit(code)
        }
        Task::Status => {
            let file = Paths::from_env()?.registration;
            return remote::command::status(service::Server::running(&file, client().no_proxy().build()?).await).await;
        }
        task @ (Task::Mcp(_)
        | Task::Signup
        | Task::Login { .. }
        | Task::Logout
        | Task::Devices
        | Task::Approve { .. }) => {
            let server = client().no_proxy().build()?;
            let file = Paths::from_env()?.registration;
            let server = service::Server::find(&file, VERSION, server, env::current_dir()?).await?;
            let result = match task {
                Task::Mcp(action) => mcp::command::run(action, &server).await,
                Task::Signup => remote::command::sign_up(&server, client().build()?).await,
                Task::Login { email } => remote::command::log_in(&server, email).await,
                Task::Devices => remote::command::devices(&server).await,
                Task::Approve { code } => remote::command::approve(&server, &code).await,
                _ => remote::command::log_out(&server, client().build()?).await,
            };
            // Does not wait for a thread that still reads what the user types.
            std::process::exit(match result {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("Error: {error:#}");
                    1
                }
            })
        }
    };

    let paths = Paths::from_env()?;
    std::fs::create_dir_all(&paths.tmp)?;
    std::fs::create_dir_all(&paths.data)?;
    let claim = claim::serve(&paths.database)?;
    let given = setting("SERVER_PASSWORD");
    let password = given.clone().unwrap_or_else(|| BASE64_URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()));
    let listener = TcpListener::bind((hostname, port)).await.context("cannot listen")?;
    let address = format!("http://{}", listener.local_addr()?);
    // Clients that find us from here on have to wait until we answer, but do not start a server of their own.
    let registration = Registration::new(&paths.registration, VERSION, &address, &password)?;
    let stop = CancellationToken::new();
    let Workshop { bus, db, config, lists, sessions, engine, sharing } = Workshop::open(&paths, &stop).await?;
    let remote = Arc::new(Remote::new(&paths, engine.clone(), sharing.clone()));
    let app = App {
        version: VERSION,
        password,
        here: env::current_dir()?,
        tmp: paths.tmp.clone(),
        address: address.clone(),
        config,
        lists,
        engine: engine.clone(),
        finder: Finder::default(),
        tickets: Default::default(),
        remote: remote.clone(),
        sharing: sharing.clone(),
        branches: vcs::Watch::new(bus.clone())?,
        bus,
        sessions,
        stop: stop.clone(),
    };

    let nobody_runs = claim::resume(&paths.database)?;
    if nobody_runs.is_none() {
        tracing::warn!("`thinkite run` is at work, so what was cut off waits for the next start");
    }
    engine.begin(nobody_runs.is_some()).await.context("cannot continue the last work")?;
    drop(nobody_runs);

    println!("server listening on {address}");
    if given.is_none() {
        println!("server password {}", app.password);
    }
    let mut terminate = signal(SignalKind::terminate())?;
    let farewell = tokio::spawn({
        let (stop, remote) = (stop.clone(), remote.clone());
        async move {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            stop.cancel();
            tokio::join!(engine.close(), remote.close());
        }
    });
    if sharing.is_used() {
        match remote.key().await {
            Ok(key) => sharing.begin(key, stop.clone()),
            Err(error) => tracing::error!(%error, "cannot share keys with the other devices"),
        }
    }
    let router = http::router(Arc::new(app));
    if let Err(error) = remote.begin(router.clone()).await {
        tracing::error!(%error, "remote control does not go on");
    }
    let serve = axum::serve(listener, router).with_graceful_shutdown(stop.clone().cancelled_owned());
    let late = async {
        stop.cancelled().await;
        tokio::time::sleep(PATIENCE).await;
    };
    tokio::select! {
        result = serve => result?,
        () = late => tracing::warn!("some requests did not finish in time"),
    }
    if stop.is_cancelled() {
        farewell.await?;
    }
    db.close().await;
    // Once the entry is gone, another server may start.
    drop(claim);
    drop(registration);
    // Does not wait for a thread that never comes back, such as one with a script that is stuck.
    std::process::exit(0)
}

fn client() -> reqwest::ClientBuilder {
    reqwest::Client::builder().user_agent(run::USER_AGENT)
}

/// Everything the agent works with, whether or not there is a server around it.
struct Workshop {
    bus: Bus,
    db: Database,
    config: Arc<Config>,
    lists: Arc<Lists>,
    sessions: Arc<Sessions>,
    engine: Arc<run::Engine>,
    sharing: Arc<Sharing>,
}

impl Workshop {
    async fn open(paths: &Paths, stop: &CancellationToken) -> Result<Self> {
        let bus = Bus::default();
        let db = Database::open(paths, bus.clone()).await?;
        let projects = Arc::new(Projects::new(db.clone()));
        let watcher = Watcher::new()?;
        let config = Config::new(paths.clone(), projects.clone(), bus.clone(), watcher.clone())?;
        let lists = Lists::new(paths.clone(), bus.clone(), config.clone(), watcher);
        let sessions = Arc::new(Sessions::new(db.clone(), VERSION, projects));
        let sharing = Sharing::open(paths, bus.clone(), client().build()?)?;
        let accounts = Arc::new(Store::open(db.clone(), sharing.clone()).await?);
        let search = Search::new(client().build()?, db.clone(), accounts.clone());
        let models = Arc::new(Models::new(paths, db.clone(), bus.clone(), accounts, client().build()?));
        tokio::spawn(models.clone().follow_addresses(stop.clone()));
        if setting("DISABLE_MODELS_FETCH").is_none() {
            tokio::spawn(models.clone().follow(stop.clone()));
        }
        let engine =
            run::Engine::new(db.clone(), bus.clone(), paths.clone(), config.clone(), sessions.clone(), models, search)?;
        Ok(Self { bus, db, config, lists, sessions, engine, sharing })
    }
}
