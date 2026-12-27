//! Asks the `git` program about repositories, so the user's own git settings apply.

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::SystemTime;

use anyhow::{Result, ensure};
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct Repository {
    /// The folder that holds the checked-out files.
    pub worktree: PathBuf,
    pub git_dir: PathBuf,
    /// What all working copies of the repository share.
    pub common_dir: PathBuf,
}

impl Repository {
    /// Opens the repository whose `.git` lies in `folder`.
    pub async fn open(folder: &Path) -> Option<Self> {
        let text = git(folder, ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"]).await.ok()?;
        let mut lines = text.lines().map(|line| real(&folder.join(line)));
        let (git_dir, common_dir) = (lines.next()?, lines.next()?);
        Some(Self { worktree: lines.next().unwrap_or_else(|| folder.to_owned()), git_dir, common_dir })
    }

    /// The address of `origin`.
    pub async fn remote(&self) -> Option<String> {
        git(&self.worktree, ["remote", "get-url", "origin"]).await.ok().filter(|url| !url.is_empty())
    }

    pub async fn first_commit(&self) -> Option<String> {
        let commits = git(&self.worktree, ["rev-list", "--max-parents=0", "HEAD"]).await.ok()?;
        commits.lines().min().map(str::to_owned)
    }

    /// The first working copy, which the others were made from.
    pub async fn main_worktree(&self) -> PathBuf {
        if self.git_dir == self.common_dir {
            return self.worktree.clone();
        }
        let list = git(&self.worktree, ["worktree", "list", "--porcelain"]).await.unwrap_or_default();
        // git always lists the main one first.
        let main = list.lines().find_map(|line| line.strip_prefix("worktree "));
        main.map_or_else(|| self.worktree.clone(), PathBuf::from)
    }

    /// Changes when the address, the first commit or the settings may have changed.
    pub fn stamp(&self) -> Vec<Option<(SystemTime, u64)>> {
        let own = ["HEAD", "config.worktree"].map(|name| self.git_dir.join(name));
        let shared = ["config", "packed-refs", "opencode", "refs/heads"].map(|name| self.common_dir.join(name));
        let head = fs::read_to_string(&own[0]).unwrap_or_default();
        let branch = head.trim().strip_prefix("ref: ").map(|name| self.common_dir.join(name));
        let look = |file: &PathBuf| fs::metadata(file).ok().and_then(|info| Some((info.modified().ok()?, info.len())));
        own.iter().chain(&shared).chain(&branch).map(look).collect()
    }
}

/// The path without links, or as it is when it does not exist.
pub fn real(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}

async fn git(folder: &Path, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Result<String> {
    let output = Command::new("git").args(args).current_dir(folder).stdin(Stdio::null()).output().await?;
    ensure!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    Ok(String::from_utf8(output.stdout)?.trim_end().to_owned())
}
