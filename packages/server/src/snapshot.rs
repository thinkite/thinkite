//! Remembers the files of a project before and after each step, so that changes can be shown and taken back. The copies
//! live in a git store of our own; the user's repository is only read.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::process::{Output, Stdio};

use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::git::Repository;
use crate::lock::Locks;

/// New files larger than this are left out. They are mostly downloads and build results.
const MAX_FILE: u64 = 2 * 1024 * 1024;

/// Lines around a change that amount to the whole file. Git doubles the number, so it must not come close to 2^31.
pub const WHOLE_FILE: u32 = 1_000_000;
/// The names of more files may not fit on one command line.
const AT_ONCE: usize = 500;
/// Longer differences are not shown. The names of the files still are.
const MAX_PATCH: usize = 10_000_000;

/// How a file differs between two snapshots.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileDiff {
    pub file: String,
    pub patch: String,
    pub additions: u32,
    pub deletions: u32,
    pub status: Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Added,
    Deleted,
    Modified,
}

pub struct Snapshots {
    folder: PathBuf,
    home: PathBuf,
    /// Two snapshots of the same folder at once would fight over the index.
    locks: Locks<PathBuf>,
}

/// The store that belongs to one working copy.
pub struct Store<'a> {
    repository: &'a Repository,
    git_dir: PathBuf,
}

impl Snapshots {
    pub fn new(data: &Path, home: &Path) -> Self {
        Self { folder: data.join("snapshot"), home: home.to_owned(), locks: Locks::default() }
    }

    pub fn store<'a>(&self, project: &str, repository: &'a Repository) -> Store<'a> {
        // The same name as in opencode, so that each can take back changes that the other has made.
        let hash = Sha1::digest(repository.worktree.as_os_str().as_encoded_bytes());
        let name: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        Store { repository, git_dir: self.folder.join(project).join(name) }
    }

    /// Takes a picture of the files as they are now. Nothing depends on it, so a failure is only noted in the log.
    pub async fn take(&self, store: &Store<'_>) -> Option<String> {
        let worktree = &store.repository.worktree;
        // Such a folder would contain the store itself, and most of the disk.
        if self.home.starts_with(worktree) || self.folder.starts_with(worktree) {
            return None;
        }
        let _turn = self.locks.lock(store.git_dir.clone()).await;
        let taken = store.take().await;
        taken.inspect_err(|error| tracing::warn!(%error, "no snapshot")).ok()
    }

    /// Brings each file back to how it was in its snapshot. A file that did not exist then is removed.
    pub async fn restore(&self, store: &Store<'_>, files: &IndexMap<String, String>) -> Result<()> {
        let _turn = self.locks.lock(store.git_dir.clone()).await;
        store.restore(files).await
    }
}

impl Store<'_> {
    async fn take(&self) -> Result<String> {
        if !self.git_dir.join("HEAD").exists() {
            self.create().await?;
        }
        let ignored = format!("--exclude-from={}", self.repository.common_dir.join("info/exclude").display());
        let mut list = vec!["ls-files", "-z", "--others", "--exclude-standard"];
        if self.repository.common_dir.join("info/exclude").is_file() {
            list.push(&ignored);
        }
        let changed = self.git(["diff-files", "-z", "--name-only"], None);
        let (changed, new) = tokio::join!(changed, self.git(list, None));
        let (changed, new) = (changed?, new?);
        let small = |file: &&[u8]| {
            let path = self.repository.worktree.join(as_path(file));
            // A name that ends in a slash is a repository inside this one.
            !file.ends_with(b"/") && path.symlink_metadata().is_ok_and(|info| info.len() <= MAX_FILE)
        };
        let mut files = changed.clone();
        for file in split(&new).filter(small) {
            files.extend(file);
            files.push(0);
        }
        if !files.is_empty() {
            self.git(["update-index", "--add", "--remove", "-z", "--stdin"], Some(files)).await?;
        }
        let tree = self.git(["write-tree"], None).await?;
        Ok(String::from_utf8(tree)?.trim().to_owned())
    }

    /// The new store starts with what the repository knows already, so that the first snapshot is quick too.
    async fn create(&self) -> Result<()> {
        tokio::fs::create_dir_all(&self.git_dir).await?;
        self.git(["init", "--quiet"], None).await?;
        let objects = self.repository.common_dir.join("objects");
        let info = self.git_dir.join("objects/info");
        tokio::fs::create_dir_all(&info).await?;
        tokio::fs::write(info.join("alternates"), format!("{}\n", objects.display())).await?;
        let index = self.repository.git_dir.join("index");
        if index.exists() {
            tokio::fs::copy(index, self.git_dir.join("index")).await?;
        }
        Ok(())
    }

    /// The files that differ between two snapshots.
    pub async fn changed(&self, from: &str, to: &str) -> Vec<String> {
        if from == to {
            return vec![];
        }
        match self.git(["diff-tree", "-r", "-z", "--name-only", from, to], None).await {
            Ok(names) => split(&names).map(|name| String::from_utf8_lossy(name).into_owned()).collect(),
            Err(error) => {
                tracing::warn!(%error, "cannot compare snapshots");
                vec![]
            }
        }
    }

    /// How the files differ between two snapshots, with `context` lines around each change. `only` limits it to those
    /// files. Files that the user's repository ignores are left out.
    pub async fn diff(&self, from: &str, to: &str, context: u32, only: Option<&[String]>) -> Result<Vec<FileDiff>> {
        if from == to || only.is_some_and(<[String]>::is_empty) {
            return Ok(vec![]);
        }
        let diff = |options: &[&str]| {
            let args = ["diff", "--no-renames", "--no-ext-diff"].into_iter().chain(options.to_vec());
            self.git(args.chain([from, to]).map(str::to_owned).collect::<Vec<_>>(), None)
        };
        let around = format!("--unified={context}");
        let (kinds, counts, patch) = (["--name-status", "-z"], ["--numstat", "-z"], [around.as_str()]);
        let (kinds, counts, patch) = tokio::try_join!(diff(&kinds), diff(&counts), diff(&patch))?;

        let kinds: Vec<_> = split(&kinds).map(String::from_utf8_lossy).collect();
        let names: Vec<_> = kinds.as_chunks().0.iter().map(|[_, name]| name.to_string()).collect();
        let ignored = self.ignored(&names).await?;
        let counts: Vec<_> = split(&counts).map(String::from_utf8_lossy).collect();
        let patch = String::from_utf8_lossy(&patch);
        let patches: Vec<_> = if patch.len() > MAX_PATCH { vec![] } else { patches(&patch) };
        // All three lists have one entry for each file, in the same order.
        let one = |(index, [kind, file]): (usize, &[std::borrow::Cow<str>; 2])| {
            let counts = counts.get(index)?;
            // Git counts no lines in files that are not text.
            let patch = patches.get(index).filter(|_| !counts.starts_with('-'));
            let mut counts = counts.split('\t').map(|count| count.parse().unwrap_or(0));
            Some(FileDiff {
                file: file.to_string(),
                patch: patch.map(|patch| (*patch).to_owned()).unwrap_or_default(),
                additions: counts.next()?,
                deletions: counts.next()?,
                status: match kind.chars().next()? {
                    'A' => Kind::Added,
                    'D' => Kind::Deleted,
                    _ => Kind::Modified,
                },
            })
        };
        let all = kinds.as_chunks().0.iter().enumerate().filter_map(one);
        let wanted = |file: &String| only.is_none_or(|only| only.contains(file)) && !ignored.contains(file);
        Ok(all.filter(|diff| wanted(&diff.file)).collect())
    }

    /// Which of these files the user's repository ignores.
    async fn ignored(&self, files: &[String]) -> Result<HashSet<String>> {
        let input = files.iter().flat_map(|file| [file.as_bytes(), b"\0"].concat()).collect();
        let mut git = Command::new("git");
        git.args(["check-ignore", "-z", "--stdin"]).current_dir(&self.repository.worktree);
        let output = run(&mut git, Some(input)).await?;
        // 1 means that none of them is ignored.
        ensure!(matches!(output.status.code(), Some(0 | 1)), "{}", String::from_utf8_lossy(&output.stderr).trim());
        Ok(split(&output.stdout).map(|name| String::from_utf8_lossy(name).into_owned()).collect())
    }

    async fn restore(&self, files: &IndexMap<String, String>) -> Result<()> {
        let mut trees: IndexMap<&str, Vec<&str>> = IndexMap::new();
        for (file, tree) in files {
            if Path::new(file).components().any(|part| !matches!(part, Component::Normal(_))) {
                bail!("Path escapes the project: {file}");
            }
            trees.entry(tree).or_default().push(file);
        }
        let mut gone = vec![];
        for (tree, files) in trees {
            let mut known = HashSet::new();
            for some in files.chunks(AT_ONCE) {
                let names = ["--literal-pathspecs", "ls-tree", "-z", "--name-only", tree, "--"];
                let found = self.git(names.iter().chain(some), None).await?;
                known.extend(split(&found).map(|name| String::from_utf8_lossy(name).into_owned()));
            }
            let (there, not): (Vec<&str>, Vec<&str>) = files.into_iter().partition(|file| known.contains(*file));
            if !there.is_empty() {
                let from = format!("--source={tree}");
                let list = ["--pathspec-from-file=-", "--pathspec-file-nul"];
                let restore = ["--literal-pathspecs", "restore", "--worktree", &from].into_iter().chain(list);
                self.git(restore, Some(there.join("\0").into_bytes())).await?;
            }
            gone.extend(not);
        }
        // Last, so that a file that cannot be removed does not keep the others from coming back.
        for file in gone {
            let path = self.repository.worktree.join(file);
            let removed = match path.symlink_metadata() {
                Ok(info) if info.is_dir() => tokio::fs::remove_dir_all(&path).await,
                Ok(_) => tokio::fs::remove_file(&path).await,
                Err(_) => Ok(()),
            };
            removed.with_context(|| format!("Failed to remove {file}"))?;
        }
        Ok(())
    }

    async fn git(&self, args: impl IntoIterator<Item = impl AsRef<OsStr>>, input: Option<Vec<u8>>) -> Result<Vec<u8>> {
        let mut git = Command::new("git");
        git.arg("--git-dir")
            .arg(&self.git_dir)
            .arg("--work-tree")
            .arg(&self.repository.worktree)
            .args(["-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"])
            .args(args)
            .current_dir(&self.repository.worktree);
        let output = run(&mut git, input).await?;
        ensure!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr).trim());
        Ok(output.stdout)
    }
}

async fn run(git: &mut Command, input: Option<Vec<u8>>) -> Result<Output> {
    let mut child = git
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let stdin = child.stdin.take();
    // Git may answer before it has read everything, so both have to go on at once.
    let feed = async {
        if let (Some(input), Some(mut stdin)) = (input, stdin) {
            // It fails when git has stopped, and then git itself says why.
            let _ = stdin.write_all(&input).await;
        }
    };
    let ((), output) = tokio::join!(feed, child.wait_with_output());
    Ok(output?)
}

/// The output of `git diff`, cut into the pieces for each file.
pub fn patches(all: &str) -> Vec<&str> {
    let header = |at: usize| all[at..].lines().next();
    let mut starts: Vec<_> = all.match_indices("\ndiff --git ").map(|(at, _)| at + 1).collect();
    starts.insert(0, 0);
    // A file that turns into a link comes in two pieces, first gone and then new.
    starts.dedup_by_key(|at| header(*at));
    starts.push(all.len());
    starts.windows(2).map(|ends| &all[ends[0]..ends[1]]).filter(|patch| !patch.is_empty()).collect()
}

fn split(names: &[u8]) -> impl Iterator<Item = &[u8]> {
    names.split(|byte| *byte == 0).filter(|name| !name.is_empty())
}

fn as_path(bytes: &[u8]) -> &Path {
    use std::os::unix::ffi::OsStrExt;
    Path::new(OsStr::from_bytes(bytes))
}
