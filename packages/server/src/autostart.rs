//! Starts the server together with the computer, on Linux with systemd. On a Mac the app does that.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use etcetera::base_strategy::{BaseStrategy, Xdg};

const UNIT: &str = "thinkite.service";

/// Tells whether it does so here. The server that runs already is left alone, see [`crate::service::restart`].
pub fn enable() -> Result<bool> {
    if !cfg!(target_os = "linux") {
        return Ok(false);
    }
    // Fails where there is no systemd, such as in most containers.
    run("systemctl", &["--user", "show-environment"]).context("there is no systemd for this user")?;
    let file = file()?;
    let path = env::var("PATH").unwrap_or_default();
    fs::create_dir_all(file.parent().context("no folder for units")?)?;
    fs::write(&file, unit(&env::current_exe()?, &path))?;
    run("systemctl", &["--user", "daemon-reload"])?;
    run("systemctl", &["--user", "enable", UNIT])?;
    // Otherwise it starts only when the user logs in, and ends when they leave.
    run("loginctl", &["enable-linger"]).context("this needs `sudo loginctl enable-linger $USER` once")?;
    Ok(true)
}

pub fn disable() -> Result<()> {
    let file = file()?;
    if !cfg!(target_os = "linux") || !file.exists() {
        return Ok(());
    }
    run("systemctl", &["--user", "disable", UNIT])?;
    fs::remove_file(&file)?;
    run("systemctl", &["--user", "daemon-reload"])
}

/// Starts the server as the computer does, if that is with `program`. It then also comes back after a crash.
pub fn start(program: &Path) -> bool {
    let unit = file().and_then(|file| Ok(fs::read_to_string(file)?));
    cfg!(target_os = "linux")
        && unit.is_ok_and(|unit| unit.contains(&command(program)))
        && run("systemctl", &["--user", "restart", UNIT]).is_ok()
}

fn file() -> Result<PathBuf> {
    Ok(Xdg::new()?.config_dir().join("systemd/user").join(UNIT))
}

/// The agent's commands get the same programs as in the shell that this was called from. The first lines that the server
/// prints hold its password, so they go nowhere.
fn unit(program: &Path, path: &str) -> String {
    format!(
        "# Written by `thinkite login`, and removed by `thinkite logout`.\n\
         [Unit]\nDescription=Thinkite\n\n\
         [Service]\n{}\nEnvironment={}\nWorkingDirectory=%h\n\
         StandardOutput=null\nRestart=on-failure\n\n\
         [Install]\nWantedBy=default.target\n",
        command(program),
        quoted(&format!("PATH={path}")),
    )
}

fn command(program: &Path) -> String {
    format!("ExecStart={} serve --port 0", quoted(&program.to_string_lossy()).replace('$', "$$"))
}

/// As systemd reads it, for which `%` is special too.
fn quoted(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%"))
}

fn run(program: &str, args: &[&str]) -> Result<()> {
    let output = Command::new(program).args(args).stdin(Stdio::null()).output();
    let output = output.with_context(|| format!("cannot run {program}"))?;
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr);
        bail!("{program} failed: {}", said.lines().next().unwrap_or("it does not say why"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strange_folders_survive() {
        let unit = unit(Path::new("/opt/100% $mine/thinkite"), "/usr/bin:/a \"b\"");
        assert!(unit.contains("ExecStart=\"/opt/100%% $$mine/thinkite\" serve --port 0\n"), "{unit}");
        assert!(unit.contains("Environment=\"PATH=/usr/bin:/a \\\"b\\\"\"\n"), "{unit}");
    }
}
