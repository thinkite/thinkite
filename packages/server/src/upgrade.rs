//! `thinkite upgrade` puts the newest release in the place of this program. The script that came with that
//! release does the work: only it knows every file of it.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::Deserialize;

use crate::paths::{VERSION, setting};
use crate::service;

const RELEASES: &str = "https://api.github.com/repos/thinkite/thinkite/releases";
const INSTALL: &str = "install.sh";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

pub async fn run(registration: &Path, web: reqwest::Client, local: reqwest::Client) -> Result<()> {
    // Its folder, and not that of a link to it.
    let ours = fs::canonicalize(std::env::current_exe()?)?;
    let is_in_app = ours.ancestors().any(|folder| folder.extension().is_some_and(|kind| kind == "app"));
    ensure!(!is_in_app, "this program is a part of the Thinkite app, which brings itself up to date");

    let ask = async |address: &str| {
        web.get(address).timeout(Duration::from_secs(30)).send().await.and_then(|it| it.error_for_status())
    };
    let answer = ask(setting("RELEASES").as_deref().unwrap_or(RELEASES)).await;
    let releases: Vec<Release> = answer.context("cannot ask GitHub for the releases")?.json().await?;
    let Some((newest, script)) = newest(&releases, &Version::parse(VERSION)?) else {
        println!("thinkite {VERSION} is the newest one.");
        return Ok(());
    };
    println!("Installing thinkite {newest} in place of {VERSION} …");
    let script = ask(script).await.context("cannot download its install.sh")?.text().await?;
    let program = install(&script, &ours).with_context(|| format!("thinkite {newest} was not installed"))?;

    if service::Server::running(registration, local.clone()).await.is_none() {
        println!("Done.");
        return Ok(());
    }
    let is_started = Command::new(&program).arg("start").status().context("cannot start the new one")?.success();
    ensure!(is_started, "it is installed, but the server did not change over");
    println!("Done. The server goes on with it.");
    Ok(())
}

/// Its version and the address of its script. Only who has a trial version gets trials.
fn newest<'a>(releases: &'a [Release], current: &Version) -> Option<(Version, &'a str)> {
    let whole = |release: &'a Release| {
        let version = Version::parse(release.tag_name.strip_prefix('v')?).ok()?;
        let script = release.assets.iter().find(|asset| asset.name == INSTALL)?;
        Some((version, script.browser_download_url.as_str()))
    };
    let releases = releases.iter().filter_map(whole);
    releases.filter(|(it, _)| it > current && (it.pre.is_empty() || !current.pre.is_empty())).max()
}

fn install(script: &str, ours: &Path) -> Result<PathBuf> {
    let folder = ours.parent().context("this program is in no folder")?;
    let mut shell = Command::new("sh");
    shell.args(["-c", script]).stdin(Stdio::null());
    // What it says is for people who install it for the first time.
    shell.stdout(Stdio::null());
    let status = shell.env("THINKITE_INSTALL_DIR", folder).status()?;
    ensure!(status.success(), "its install.sh failed");
    Ok(folder.join("thinkite"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_who_has_a_trial_gets_trials() {
        let release = |tag: &str, files: &[&str]| Release {
            tag_name: tag.to_owned(),
            assets: files.iter().map(|&name| Asset { name: name.into(), browser_download_url: tag.into() }).collect(),
        };
        let releases = [
            release("v0.9.0", &["Thinkite-0.9.0-arm64.dmg"]),
            release("v0.8.0-alpha.10", &["install.sh"]),
            release("v0.8.0-alpha.9", &["install.sh"]),
            release("v0.7.0", &["install.sh"]),
            release("something", &["install.sh"]),
        ];
        let newest = |current: &str| newest(&releases, &Version::parse(current).unwrap()).map(|(_, script)| script);
        assert_eq!(newest("0.7.0-alpha.1"), Some("v0.8.0-alpha.10"));
        assert_eq!(newest("0.6.0"), Some("v0.7.0"));
        assert_eq!(newest("0.7.0"), None);
        assert_eq!(newest("0.8.0-alpha.10"), None);
    }
}
