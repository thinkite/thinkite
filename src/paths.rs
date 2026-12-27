//! Where the server keeps its files. The `XDG_*` variables are honoured on every system.

use std::env;
use std::path::PathBuf;

use anyhow::Result;
use etcetera::base_strategy::{BaseStrategy, Xdg};

use crate::switches::Switches;

pub const APP: &str = env!("CARGO_PKG_NAME");

/// What the user knows us by. The settings are called so.
const NAME: &str = "thinkite";

/// What clients are told.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone)]
pub struct Paths {
    pub home: PathBuf,
    pub config: PathBuf,
    pub data: PathBuf,
    pub database: PathBuf,
    /// Tells clients where the server is.
    pub registration: PathBuf,
    pub tmp: PathBuf,
    pub switches: Switches,
}

impl Paths {
    pub fn from_env() -> Result<Self> {
        let xdg = Xdg::new()?;
        let data = xdg.data_dir().join(APP);
        let state = xdg.state_dir().unwrap_or_else(|| xdg.home_dir().join(".local/state"));
        Ok(Self {
            home: xdg.home_dir().to_owned(),
            config: setting("CONFIG_DIR").map_or_else(|| xdg.config_dir().join(NAME), PathBuf::from),
            // A relative path is meant inside the data folder.
            database: data.join(setting("DB").unwrap_or_else(|| format!("{APP}.db"))),
            data,
            registration: state.join(APP).join("service.json"),
            tmp: env::temp_dir().join(APP),
            switches: Switches::read(setting),
        })
    }
}

/// The value of `OC_SLIM_<name>`, unless it is empty.
pub fn setting(name: &str) -> Option<String> {
    env::var(format!("OC_SLIM_{name}")).ok().filter(|value| !value.is_empty())
}
