mod account;
mod agent;
mod attachment;
mod command;
mod config;
mod db;
mod errand;
mod error;
mod event;
mod find;
mod form;
mod git;
mod http;
mod id;
mod input;
mod job;
mod launch;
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
mod run;
mod script;
mod service;
mod session;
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

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use clap::{Args, Parser, Subcommand};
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
use crate::paths::{Identity, Paths, setting};
use crate::project::Projects;
use crate::service::Registration;
use crate::session::Sessions;
use crate::watch::Watcher;
use crate::websearch::Search;

/// How long requests may take to finish once the server is told to stop.
const PATIENCE: Duration = Duration::from_secs(5);

/// A small agent server that takes the place of the one behind opencode. Like `opencode`, it opens the interface unless told
/// otherwise.
#[derive(Parser)]
#[command(version)]
struct Options {
    /// Take the place of the opencode server, with its settings, accounts and sessions. Nothing starts without this.
    #[arg(long, global = true)]
    as_opencode: bool,
    /// Also if opencode is working on something.
    #[arg(long, global = true)]
    force: bool,
    #[command(subcommand)]
    task: Option<Task>,
    /// A folder, or anything else that opencode takes.
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    rest: Vec<String>,
}

#[derive(Subcommand)]
enum Task {
    /// Run only the server, until Ctrl+C.
    Serve(Serve),
    /// Stop the running oc-slim. Work that is cut off goes on with the next one, or in opencode.
    Stop,
    /// Give the agent one task and print what it does, without a server and without opencode. `run --help` says more.
    #[command(disable_help_flag = true)]
    Run {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        rest: Vec<String>,
    },
}

#[derive(Args)]
struct Serve {
    /// Instead of what is set for the server of opencode.
    #[arg(long)]
    hostname: Option<String>,
    /// Instead of what is set for the server of opencode.
    #[arg(long)]
    port: Option<u16>,
    /// Stay away from opencode, with settings, accounts and sessions of its own. For tests.
    #[arg(long, hide = true, conflicts_with_all = ["as_opencode", "force"])]
    own: bool,
    /// Continue what the last exit cut off, as is always done in the place of opencode.
    #[arg(long, hide = true, requires = "own")]
    resume: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let Options { as_opencode, force, task, rest } = Options::parse();
    let level = EnvFilter::try_from_env("OC_SLIM_LOG").unwrap_or_else(|_| EnvFilter::new("warn"));
    tracing_subscriber::fmt().with_env_filter(level).with_writer(std::io::stderr).init();
    // Fails only if there is one already. The SDK uses the same.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let nearby = client().no_proxy().build()?;
    let options = match task {
        Some(Task::Stop) => return launch::stop(&nearby).await,
        Some(Task::Serve(serve)) if as_opencode || serve.own => serve,
        None if as_opencode => return launch::interface(force, &rest, &nearby).await,
        // The one of opencode, with oc-slim behind it.
        Some(Task::Run { mut rest }) if as_opencode => {
            rest.insert(0, "run".to_owned());
            return launch::interface(force, &rest, &nearby).await;
        }
        Some(Task::Run { rest }) => {
            let errand = errand::Errand::parse_from(["oc-slim run".to_owned()].into_iter().chain(rest));
            let code = errand::run(errand).await.unwrap_or_else(|error| {
                eprintln!("Error: {error:#}");
                1
            });
            std::process::exit(code)
        }
        // Nobody should be surprised that it works with their real sessions.
        _ => bail!(launch::EXPLANATION),
    };

    let identity = if options.own { Identity::Own } else { Identity::Opencode };
    let paths = Paths::from_env(identity)?;
    let (mut hostname, mut port, mut given) = ("127.0.0.1".to_owned(), 4096, setting("SERVER_PASSWORD"));
    if as_opencode {
        let settings = service::Settings::read(&paths.config)?;
        (hostname, port, given) = (settings.hostname, settings.port, settings.password);
        // Before anything is ended, so that opencode keeps running if we cannot do its work.
        db::check_opencode(&paths)?;
        service::take_over(&paths.registration, &nearby, force).await?;
        launch::warn(&paths);
    }
    let place = (options.hostname.unwrap_or(hostname), options.port.unwrap_or(port));
    std::fs::create_dir_all(&paths.tmp)?;
    std::fs::create_dir_all(&paths.own)?;
    let password = given.clone().unwrap_or_else(|| BASE64_URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()));
    let listener = TcpListener::bind(place).await.context("cannot listen")?;
    let address = format!("http://{}", listener.local_addr()?);
    // Clients that find us from here on have to wait until we answer, but do not start a server of their own.
    let register = |file| Registration::new(file, identity.version(), &address, &password);
    let registration = as_opencode.then(|| register(&paths.registration)).transpose()?;
    let entry = as_opencode.then(|| register(&paths.entry)).transpose()?;
    let stop = CancellationToken::new();
    let Workshop { bus, db, config, lists, sessions, engine } = Workshop::open(&paths, identity, &stop).await?;
    let app = App {
        version: identity.version(),
        password,
        here: env::current_dir()?,
        tmp: paths.tmp.clone(),
        address: address.clone(),
        config,
        lists,
        engine: engine.clone(),
        finder: Finder::default(),
        tickets: Default::default(),
        branches: vcs::Watch::new(bus.clone())?,
        bus,
        sessions,
        stop: stop.clone(),
    };

    tokio::spawn(engine.clone().follow_goals());
    // Nobody else uses the database of opencode now, and opencode itself continues its work at the start too.
    engine.begin(options.resume || as_opencode).await.context("cannot continue the last work")?;

    println!("server listening on {address}");
    if given.is_none() && !as_opencode {
        println!("server password {}", app.password);
    }
    let mut terminate = signal(SignalKind::terminate())?;
    let farewell = tokio::spawn({
        let stop = stop.clone();
        async move {
            let replaced = async {
                match &registration {
                    Some(registration) => registration.replaced().await,
                    None => std::future::pending().await,
                }
                tracing::warn!("another server has taken over");
            };
            tokio::select! {
                () = replaced => {}
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            stop.cancel();
            engine.close().await;
            registration
        }
    });
    let serve =
        axum::serve(listener, http::router(Arc::new(app))).with_graceful_shutdown(stop.clone().cancelled_owned());
    let late = async {
        stop.cancelled().await;
        tokio::time::sleep(PATIENCE).await;
    };
    tokio::select! {
        result = serve => result?,
        () = late => tracing::warn!("some requests did not finish in time"),
    }
    // The entry goes last. Until then, clients wait for us instead of starting another server.
    let registration = if stop.is_cancelled() { farewell.await? } else { None };
    db.close().await;
    drop((registration, entry));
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
}

impl Workshop {
    async fn open(paths: &Paths, identity: Identity, stop: &CancellationToken) -> Result<Self> {
        let bus = Bus::default();
        let db = Database::open(paths, identity, bus.clone()).await?;
        let projects = Arc::new(Projects::new(db.clone()));
        let watcher = Watcher::new()?;
        let config = Config::new(paths.clone(), projects.clone(), bus.clone(), watcher.clone())?;
        let lists = Lists::new(paths.clone(), bus.clone(), config.clone(), watcher);
        let sessions = Arc::new(Sessions::new(db.clone(), identity.version(), projects));
        let accounts = Arc::new(Store::open(db.clone()).await?);
        let search = Search::new(client().build()?, db.clone(), accounts.clone());
        let models = Arc::new(Models::new(paths, db.clone(), bus.clone(), accounts, client().build()?));
        tokio::spawn(models.clone().follow_workspace(stop.clone()));
        if setting("DISABLE_MODELS_FETCH").is_none() {
            tokio::spawn(models.clone().follow(stop.clone()));
        }
        let engine =
            run::Engine::new(db.clone(), bus.clone(), paths.clone(), config.clone(), sessions.clone(), models, search)?;
        Ok(Self { bus, db, config, lists, sessions, engine })
    }
}
