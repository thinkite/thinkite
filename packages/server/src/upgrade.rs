//! `thinkite upgrade` puts the newest release in the place of this program. The script that installs it does the work.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::Deserialize;

use crate::paths::{VERSION, setting};
use crate::{autostart, service};

const RELEASES: &str = "https://api.github.com/repos/thinkite/thinkite/releases";
const INSTALL: &str = include_str!("../install.sh");

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
}

pub async fn run(registration: &Path, web: reqwest::Client, local: reqwest::Client) -> Result<()> {
    // Its folder, and not that of a link to it.
    let ours = fs::canonicalize(std::env::current_exe()?)?;
    let is_in_app = ours.ancestors().any(|folder| folder.extension().is_some_and(|kind| kind == "app"));
    ensure!(!is_in_app, "this program is a part of the Thinkite app, which brings itself up to date");

    let address = setting("RELEASES").unwrap_or_else(|| RELEASES.to_owned());
    let answer = web.get(address).timeout(Duration::from_secs(30)).send().await.and_then(|it| it.error_for_status());
    let releases: Vec<Release> = answer.context("cannot ask GitHub for the releases")?.json().await?;
    let Some(newest) = newest(&releases, &Version::parse(VERSION)?) else {
        println!("thinkite {VERSION} is the newest one.");
        return Ok(());
    };
    println!("Installing thinkite {newest} in place of {VERSION} …");
    let program = install(&newest, &ours)?;

    if service::Server::running(registration, local.clone()).await.is_none() {
        println!("Done.");
        return Ok(());
    }
    if autostart::restart() {
        service::wait(registration, &local).await;
    }
    // Does nothing if the new one runs already.
    let is_started = Command::new(&program).arg("start").status().context("cannot start the new one")?.success();
    ensure!(is_started, "it is installed, but the server did not change over");
    println!("Done. The server goes on with it.");
    Ok(())
}

/// Only who has a trial version gets trials.
fn newest(releases: &[Release], current: &Version) -> Option<Version> {
    let is_whole = |release: &&Release| release.assets.iter().any(|asset| asset.name == "install.sh");
    let version = |release: &Release| Version::parse(release.tag_name.strip_prefix('v')?).ok();
    let versions = releases.iter().filter(is_whole).filter_map(version);
    versions.filter(|it| it > current && (it.pre.is_empty() || !current.pre.is_empty())).max()
}

fn install(version: &Version, ours: &Path) -> Result<PathBuf> {
    let folder = ours.parent().context("this program is in no folder")?;
    let mut script = Command::new("sh");
    script.args(["-c", INSTALL]).stdin(Stdio::null());
    // What it says is for people who install it for the first time.
    script.stdout(Stdio::null());
    script.env("THINKITE_VERSION", format!("v{version}")).env("THINKITE_INSTALL_DIR", folder);
    ensure!(script.status()?.success(), "thinkite {version} was not installed");
    Ok(folder.join("thinkite"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_who_has_a_trial_gets_trials() {
        let release = |tag: &str, files: &[&str]| Release {
            tag_name: tag.to_owned(),
            assets: files.iter().map(|name| Asset { name: (*name).to_owned() }).collect(),
        };
        let releases = [
            release("v0.9.0", &["Thinkite-0.9.0-arm64.dmg"]),
            release("v0.8.0-alpha.10", &["install.sh"]),
            release("v0.8.0-alpha.9", &["install.sh"]),
            release("v0.7.0", &["install.sh"]),
            release("something", &["install.sh"]),
        ];
        let newest = |current: &str| newest(&releases, &Version::parse(current).unwrap()).map(|it| it.to_string());
        assert_eq!(newest("0.7.0-alpha.1").as_deref(), Some("0.8.0-alpha.10"));
        assert_eq!(newest("0.6.0").as_deref(), Some("0.7.0"));
        assert_eq!(newest("0.7.0"), None);
        assert_eq!(newest("0.8.0-alpha.10"), None);
    }
}
