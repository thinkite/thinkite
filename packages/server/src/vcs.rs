//! What git says about the files of a folder: the branch, what was changed, and how.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, DebouncedEvent, DebouncedEventBatch, Debouncer, new_debouncer};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_with::skip_serializing_none;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::event::{Bus, Event};
use crate::project::Location;
use crate::snapshot::{FileDiff, Kind, WHOLE_FILE, patches};
use crate::sort::by_name;

/// Longer differences are not shown, of one file or of all together.
const MAX_PATCH: usize = 10_000_000;
const QUIET: Duration = Duration::from_millis(50);
/// How many files of a new folder are listed, and how many are looked at for that and how long.
const MAX_FOLDER: usize = 500;
const MAX_LOOKED_AT: usize = 5000;
const MAX_LOOK: Duration = Duration::from_secs(1);

/// The user's own settings decide how files are compared, as with `git status`.
const OPTIONS: [&str; 7] =
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "-c", "core.quotepath=false"];

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Branches {
    pub current: Option<String>,
    default: Option<String>,
}

/// What a branch was made from.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Base {
    name: String,
    #[serde(rename = "ref")]
    reference: String,
    source: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Changed {
    file: String,
    additions: u32,
    deletions: u32,
    status: Kind,
}

/// One file or folder in a list of changes.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Row {
    #[serde(flatten)]
    diff: FileDiff,
    /// The folder has more files than could be listed.
    more: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename = r#""working" | "branch" | "committed""#, rename_all = "lowercase")]
pub enum Mode {
    /// The files against the last commit.
    Working,
    /// The files against where the branch began.
    Branch,
    /// The last commit against where the branch began.
    Committed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename = r#""files" | "folders""#, rename_all = "lowercase")]
pub enum New {
    /// Lists each new file.
    #[default]
    Files,
    /// Lists a new folder as one entry.
    Folders,
}

/// A folder in a working copy.
pub struct Checkout<'a> {
    pub folder: &'a Path,
    pub worktree: &'a Path,
}

struct Output {
    ok: bool,
    text: String,
    /// There was more than was asked for.
    cut: bool,
}

struct Item {
    file: String,
    status: Kind,
    is_new: bool,
}

type Counts = HashMap<String, (u32, u32)>;

/// How files differ, by their names.
#[derive(Default)]
struct Changes {
    counts: Counts,
    patches: HashMap<String, String>,
}

impl Checkout<'_> {
    async fn run(&self, folder: &Path, args: &[&str], index: Option<&Path>, most: usize) -> Result<Output> {
        let mut git = Command::new("git");
        git.args(OPTIONS).args(args).current_dir(folder).stdin(Stdio::null()).stderr(Stdio::null());
        if let Some(index) = index {
            git.env("GIT_INDEX_FILE", index);
        }
        let mut child = git.stdout(Stdio::piped()).kill_on_drop(true).spawn()?;
        let mut bytes = vec![];
        if let Some(output) = child.stdout.take() {
            output.take(most as u64 + 1).read_to_end(&mut bytes).await?;
        }
        let cut = bytes.len() > most;
        if cut {
            bytes.truncate(most);
            child.kill().await?;
        }
        Ok(Output { ok: child.wait().await?.success(), text: String::from_utf8_lossy(&bytes).into_owned(), cut })
    }

    /// What git prints, or nothing if it fails.
    async fn ask(&self, args: &[&str]) -> Option<String> {
        let output = self.run(self.folder, args, None, usize::MAX >> 1).await.ok()?;
        output.ok.then_some(output.text)
    }

    async fn line(&self, args: &[&str]) -> Option<String> {
        self.ask(args).await.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty())
    }

    async fn lines(&self, args: &[&str]) -> Vec<String> {
        let text = self.ask(args).await.unwrap_or_default();
        text.lines().map(|line| line.trim().to_owned()).filter(|line| !line.is_empty()).collect()
    }

    pub async fn branches(&self) -> Branches {
        let (current, default) = tokio::join!(self.branch(), self.main_branch());
        Branches { current, default: default.map(|(name, _)| name) }
    }

    async fn branch(&self) -> Option<String> {
        self.line(&["symbolic-ref", "--quiet", "--short", "HEAD"]).await
    }

    async fn has_commits(&self) -> bool {
        self.ask(&["rev-parse", "--verify", "HEAD"]).await.is_some()
    }

    /// The branch that others are made from, and where it is.
    async fn main_branch(&self) -> Option<(String, String)> {
        let remotes = self.lines(&["remote"]).await;
        let named = |name: &str| remotes.iter().find(|remote| *remote == name);
        let remote = named("origin").or_else(|| remotes.first().filter(|_| remotes.len() == 1));
        if let Some(remote) = remote.or_else(|| named("upstream")).or_else(|| remotes.first()) {
            let head = self.line(&["symbolic-ref", &format!("refs/remotes/{remote}/HEAD")]).await;
            let place = head.as_deref().and_then(|head| head.strip_prefix("refs/remotes/"));
            let name = place.and_then(|place| place.strip_prefix(remote.as_str())?.strip_prefix('/'));
            if let (Some(name), Some(place)) = (name, place) {
                return Some((name.to_owned(), place.to_owned()));
            }
        }
        let known = self.lines(&["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]).await;
        let usual = self.line(&["config", "init.defaultBranch"]).await;
        let candidates = usual.into_iter().chain(["main", "master"].map(str::to_owned));
        candidates.into_iter().find(|name| known.contains(name)).map(|name| (name.clone(), name))
    }

    /// The local and remote branches, the newest first.
    pub async fn all_branches(&self, search: Option<&str>, limit: usize) -> Vec<String> {
        let search = search.unwrap_or_default().trim().to_lowercase();
        let format = "--format=%(refname:lstrip=2)%00%(symref)";
        let args = ["for-each-ref", "--sort=refname", "--sort=-committerdate", format, "refs/heads", "refs/remotes"];
        let lines = self.lines(&args).await;
        // The second part is there for names that only stand for another branch.
        let names = lines.iter().filter_map(|line| line.split_once('\0')).filter(|(_, other)| other.is_empty());
        let names = names.map(|(name, _)| name).filter(|name| !name.is_empty());
        names.filter(|name| name.to_lowercase().contains(&search)).take(limit).map(str::to_owned).collect()
    }

    /// Finds the branch that this one was made from.
    pub async fn base(&self) -> Result<Option<Base>, &'static str> {
        const UNKNOWN: &str = "Choose a review base";
        if !self.has_commits().await {
            return Ok(None);
        }
        let current = self.branch().await.ok_or(UNKNOWN)?;
        let branch = format!("refs/heads/{current}");
        let log = self.lines(&["reflog", "show", "--max-count=256", "--format=%H%x00%gs", &branch]).await;
        let log: Vec<_> = log.iter().filter_map(|line| line.split_once('\0')).collect();
        if !log.iter().any(|(_, message)| message.starts_with("Branch: renamed ")) {
            let made = |(commit, message): &(&str, &str)| {
                Some((commit.to_string(), message.strip_prefix("branch: Created from ")?.to_owned()))
            };
            if let Some((commit, from)) = log.iter().find_map(made)
                && let Some((name, reference)) = self.named(&from).await
                && name != current
                && self.is_part(&commit, "HEAD").await
                && self.is_part(&commit, &reference).await
            {
                return Ok(Some(Base { name, reference, source: "reflog" }));
            }
        }
        let (name, place) = self.main_branch().await.filter(|(name, _)| *name == current).ok_or(UNKNOWN)?;
        let (_, reference) = self.named(&place).await.ok_or("The default review base is unavailable")?;
        Ok(Some(Base { name, reference, source: "default" }))
    }

    async fn is_part(&self, commit: &str, of: &str) -> bool {
        self.ask(&["merge-base", "--is-ancestor", commit, of]).await.is_some()
    }

    /// The branch that `text` names, if it names one and not just a commit.
    async fn named(&self, text: &str) -> Option<(String, String)> {
        static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^refs/(?:heads|remotes/[^/]+)/(.+)$").unwrap());
        let is_expression = text.contains(|c: char| "~^:@{}".contains(c) || c.is_whitespace());
        if text == "HEAD" || text.ends_with("/HEAD") || is_expression {
            return None;
        }
        let full = ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", text];
        let reference = self.line(&full).await.filter(|reference| !reference.ends_with("/HEAD"))?;
        let name = PLACE.captures(&reference)?[1].to_owned();
        self.commit(&reference).await?;
        Some((name, reference))
    }

    async fn commit(&self, reference: &str) -> Option<String> {
        self.line(&["rev-parse", "--verify", "--end-of-options", &format!("{reference}^{{commit}}")]).await
    }

    /// The files that differ from the last commit.
    pub async fn status(&self) -> Vec<Changed> {
        let has_commits = self.has_commits().await;
        let counts = async {
            match has_commits {
                true => self.counts(self.folder, &["HEAD", "--", "."], None).await,
                false => vec![],
            }
        };
        let (mut items, counts) = tokio::join!(self.list("all", None), counts);
        let mut counts: Counts = counts.into_iter().collect();
        items.sort_by(|a, b| by_name(&a.file, &b.file));
        let uncounted = |item: &&Item| item.status == Kind::Added && !counts.contains_key(&item.file);
        let new: Vec<_> = items.iter().filter(uncounted).map(|item| item.file.as_str()).collect();
        counts.extend(self.new_files(&new, None).await.counts);
        let row = |Item { file, status, .. }: Item| {
            let (additions, deletions) = counts.get(&file).copied().unwrap_or_default();
            Changed { file, additions, deletions, status }
        };
        items.into_iter().map(row).collect()
    }

    /// How the files differ, with `context` lines around each change.
    pub async fn diff(
        &self,
        mode: Mode,
        base: Option<&str>,
        context: Option<u32>,
        new: New,
    ) -> Result<Vec<Row>, String> {
        let around = format!("--unified={}", context.unwrap_or(WHOLE_FILE));
        let start = match (mode, self.has_commits().await) {
            (Mode::Committed, false) => return Ok(vec![]),
            (_, false) => None,
            (Mode::Working, true) => Some("HEAD".to_owned()),
            (_, true) => {
                let base = match base {
                    Some(base) => Some(base.to_owned()),
                    None => self.main_branch().await.map(|(_, place)| place),
                };
                let base = base.ok_or("No review base available")?;
                let commit = self.commit(&base).await;
                let common = match &commit {
                    Some(commit) => self.line(&["merge-base", commit, "HEAD"]).await,
                    None => None,
                };
                Some(common.ok_or_else(|| format!("No merge base available for {base}"))?)
            }
        };
        let committed = mode == Mode::Committed;
        let (known, new) = tokio::join!(self.known(start.as_deref(), committed, &around), async {
            if committed { (vec![], None) } else { self.new_items(new).await }
        });
        let (mut items, mut changes) = known.map_err(|()| "Unable to list Git changes")?;
        let (new, more) = new;
        for item in new.into_iter().filter(|item| item.is_new || start.is_none()) {
            if !items.iter().any(|known| known.file == item.file) {
                items.push(item);
            }
        }
        items.sort_by(|a, b| by_name(&a.file, &b.file));
        let missing = |item: &&Item| item.is_new || start.is_none();
        let new: Vec<_> = items.iter().filter(missing).map(|item| item.file.as_str()).collect();
        let extra = self.new_files(&new, Some(&around)).await;
        changes.counts.extend(extra.counts);
        changes.patches.extend(extra.patches);

        let mut total = 0;
        let mut rows: Vec<_> = items
            .into_iter()
            .map(|Item { file, status, .. }| {
                let (additions, deletions) = changes.counts.get(&file).copied().unwrap_or_default();
                let patch = changes.patches.remove(&file).unwrap_or_default();
                total += patch.len();
                // After the first that does not fit nothing is shown, so that nobody takes a part for the whole.
                let patch = if patch.is_empty() || total > MAX_PATCH { no_patch(&file) } else { patch };
                Row { diff: FileDiff { file, patch, additions, deletions, status }, more: None }
            })
            .collect();
        rows.extend(more.map(|file| Row {
            diff: FileDiff { file, patch: String::new(), additions: 0, deletions: 0, status: Kind::Added },
            more: Some(true),
        }));
        Ok(rows)
    }

    /// The files git knows that differ from `start`, up to the last commit or as they are now.
    async fn known(&self, start: Option<&str>, committed: bool, around: &str) -> Result<(Vec<Item>, Changes), ()> {
        let Some(start) = start else { return Ok((vec![], Changes::default())) };
        let mut range = vec![start];
        range.extend(committed.then_some("HEAD"));
        range.extend(["--", "."]);
        let args = [&["diff", "--no-ext-diff", "--no-renames", "--name-status", "-z"], range.as_slice()].concat();
        let (list, changes) = tokio::join!(self.ask(&args), self.changes(self.folder, &range, None, around));
        let list = list.ok_or(())?;
        let list: Vec<_> = list.split_terminator('\0').collect();
        let mut seen = HashSet::new();
        let pairs = list.as_chunks().0.iter().filter(|[_, file]| seen.insert(*file));
        let item = |[code, file]: &[&str; 2]| Item { file: (*file).to_owned(), status: kind(code), is_new: false };
        Ok((pairs.map(item).collect(), changes))
    }

    async fn changes(&self, folder: &Path, range: &[&str], index: Option<&Path>, around: &str) -> Changes {
        let args = [&["diff", "--patch", "--no-ext-diff", "--no-renames", around], range].concat();
        let (counts, patch) =
            tokio::join!(self.counts(folder, range, index), self.run(folder, &args, index, MAX_PATCH));
        let Ok(Output { text, cut, .. }) = patch else { return Changes::default() };
        let mut pieces = if text.is_empty() { vec![] } else { patches(&text) };
        if cut {
            pieces.pop();
        } else if pieces.len() != counts.len() {
            tracing::warn!(patches = pieces.len(), files = counts.len(), "git listed other files than it compared");
            return Changes { counts: counts.into_iter().collect(), ..Changes::default() };
        }
        // Git goes through the files in the same order both times.
        let named = counts.iter().zip(pieces).map(|((file, _), patch)| (file.clone(), patch.to_owned())).collect();
        Changes { counts: counts.into_iter().collect(), patches: named }
    }

    async fn counts(&self, folder: &Path, range: &[&str], index: Option<&Path>) -> Vec<(String, (u32, u32))> {
        let args = [&["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z"], range].concat();
        let text = self.run(folder, &args, index, usize::MAX >> 1).await.map(|output| output.text);
        let line = |line: &str| {
            let mut parts = line.splitn(3, '\t');
            // Git counts no lines in files that are not text.
            let mut count = || parts.next().map(|count| count.parse().unwrap_or(0));
            let counts = (count()?, count()?);
            Some((parts.next().filter(|file| !file.is_empty())?.to_owned(), counts))
        };
        text.unwrap_or_default().split('\0').filter_map(line).collect()
    }

    /// How files that git does not know yet differ from nothing. They are put into an index of their own, so that git
    /// treats them like all the others.
    async fn new_files(&self, files: &[&str], around: Option<&str>) -> Changes {
        let is_file = |file: &&&str| {
            let info = self.worktree.join(file).symlink_metadata();
            info.is_ok_and(|info| info.is_file() && info.len() <= MAX_PATCH as u64 / 2)
        };
        let (usual, other): (Vec<&str>, Vec<&str>) = files.iter().partition(|file| is_file(file));
        let mut all = match self.in_own_index(&usual, around).await {
            Ok(changes) => changes,
            Err(error) => {
                tracing::warn!(%error, "cannot compare the new files");
                Changes::default()
            }
        };
        for file in other.into_iter().filter(|file| !file.ends_with('/')) {
            let range = ["--no-index", "--", "/dev/null", file];
            let one = match around {
                Some(around) => self.changes(self.worktree, &range, None, around).await,
                None => Changes {
                    counts: self.counts(self.worktree, &range, None).await.into_iter().collect(),
                    ..Changes::default()
                },
            };
            // Without an index git calls the file by both names.
            all.counts.extend(one.counts.into_values().next().map(|counts| (file.to_owned(), counts)));
            all.patches.extend(one.patches.into_values().next().map(|patch| (file.to_owned(), patch)));
        }
        all
    }

    async fn in_own_index(&self, files: &[&str], around: Option<&str>) -> Result<Changes> {
        if files.is_empty() {
            return Ok(Changes::default());
        }
        let folder = std::env::temp_dir().join(crate::id::ascending("thinkite-index"));
        tokio::fs::create_dir(&folder).await?;
        let (index, list) = (folder.join("index"), folder.join("list"));
        let compared = async {
            tokio::fs::write(&list, files.join("\0")).await?;
            let from = format!("--pathspec-from-file={}", list.display());
            // Names are taken as they are, even with a `*` in them.
            let add = ["--literal-pathspecs", "-c", "core.splitIndex=false", "add", "--intent-to-add", "--force"];
            let how = ["--sparse", "--ignore-errors", &from, "--pathspec-file-nul"];
            self.run(self.worktree, &[&add[..], &how].concat(), Some(&index), 0).await?;
            Ok(match around {
                Some(around) => self.changes(self.worktree, &[], Some(&index), around).await,
                None => Changes {
                    counts: self.counts(self.worktree, &[], Some(&index)).await.into_iter().collect(),
                    ..Changes::default()
                },
            })
        };
        let changes = compared.await;
        tokio::fs::remove_dir_all(&folder).await?;
        changes
    }

    async fn list(&self, new: &str, only: Option<&[String]>) -> Vec<Item> {
        let new = format!("--untracked-files={new}");
        let names = only.map(|names| names.iter().map(|name| format!(":(literal){name}")).collect::<Vec<_>>());
        let mut args = vec!["status", "--porcelain=v1", &new, "--no-renames", "-z", "--"];
        match &names {
            Some(names) => args.extend(names.iter().map(String::as_str)),
            None => args.push("."),
        }
        let text = self.ask(&args).await.unwrap_or_default();
        let item = |line: &str| {
            let (code, file) = line.split_at_checked(3)?;
            let code = code.trim_end();
            (!file.is_empty()).then(|| Item { file: file.to_owned(), status: kind(code), is_new: code == "??" })
        };
        text.split('\0').filter_map(item).collect()
    }

    /// The files git does not know yet, and the folder if it has more than were looked at.
    async fn new_items(&self, how: New) -> (Vec<Item>, Option<String>) {
        if how == New::Files {
            return (self.list("all", None).await, None);
        }
        let items = self.list("normal", None).await;
        let own = format!("{}/", self.folder.strip_prefix(self.worktree).unwrap_or(Path::new("")).display());
        let is_inside = |item: &Item| item.is_new && item.file.ends_with('/') && own.starts_with(&item.file);
        if own == "/" || !items.iter().any(is_inside) {
            return (items, None);
        }
        // The folder itself is new, so git would only name it or one above.
        let names = std::fs::read_dir(self.folder).into_iter().flatten().flatten();
        let mut names: Vec<_> = names.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        let (mut items, mut looked, start) = (vec![], 0, Instant::now());
        for some in names.chunks(MAX_FOLDER) {
            if items.len() >= MAX_FOLDER || looked >= MAX_LOOKED_AT || start.elapsed() >= MAX_LOOK {
                break;
            }
            looked += some.len();
            items.extend(self.list("normal", Some(some)).await);
        }
        let more = items.len() > MAX_FOLDER || looked < names.len();
        items.truncate(MAX_FOLDER);
        (items, more.then_some(own))
    }
}

fn kind(code: &str) -> Kind {
    let has = |letter| code.contains(letter);
    match code {
        "??" => Kind::Added,
        _ if has('U') || has('A') == has('D') => Kind::Modified,
        _ if has('A') => Kind::Added,
        _ => Kind::Deleted,
    }
}

/// Stands for a patch that cannot be shown.
fn no_patch(file: &str) -> String {
    format!("Index: {file}\n{}\n--- {file}\t\n+++ {file}\t\n", "=".repeat(67))
}

/// Somebody asked for the branch of this place, and this is what it was.
type Watched = (Location, Option<String>);

/// Tells clients when another branch is checked out.
pub struct Watch {
    watcher: Mutex<Debouncer<RecommendedWatcher>>,
    /// By the folder with `HEAD`.
    places: Mutex<HashMap<PathBuf, Vec<Watched>>>,
    bus: Bus,
}

impl Watch {
    pub fn new(bus: Bus) -> Result<Arc<Self>> {
        let (tell, mut changes) = tokio::sync::mpsc::unbounded_channel();
        let watcher = new_debouncer(QUIET, move |events: DebounceEventResult| {
            let is_head = |event: &DebouncedEvent| event.path.ends_with("HEAD");
            // Without a list of files anything may have changed.
            if !matches!(events, Ok(DebouncedEventBatch::Events(events)) if !events.iter().any(is_head)) {
                let _ = tell.send(());
            }
        })?;
        let watch = Arc::new(Self { watcher: Mutex::new(watcher), places: Mutex::default(), bus });
        let weak = Arc::downgrade(&watch);
        tokio::spawn(async move {
            while changes.recv().await.is_some() {
                let Some(watch) = weak.upgrade() else { return };
                watch.look().await;
            }
        });
        Ok(watch)
    }

    pub fn follow(&self, git_dir: &Path, location: &Location, branch: Option<String>) {
        let place = crate::git::real(git_dir);
        let mut places = self.places.lock().unwrap();
        if !places.contains_key(&place) {
            let watched = self.watcher.lock().unwrap().watcher().watch(&place, RecursiveMode::NonRecursive);
            if let Err(error) = watched {
                tracing::warn!(place = %place.display(), %error, "cannot follow the branch");
                return;
            }
        }
        let known = places.entry(place).or_default();
        if !known.iter().any(|(other, _)| other == location) {
            known.push((location.clone(), branch));
        }
    }

    async fn look(&self) {
        let known: Vec<_> = {
            let places = self.places.lock().unwrap();
            let each =
                places.iter().flat_map(|(place, known)| known.iter().map(move |one| (place.clone(), one.clone())));
            each.collect()
        };
        for (place, (location, before)) in known {
            let folder = Path::new(&location.directory);
            let now = Checkout { folder, worktree: folder }.branch().await;
            if now == before {
                continue;
            }
            let file = place.join("HEAD");
            let changed = Event::new("filesystem.changed", json!({"file": file, "event": "change"}));
            self.bus.publish(changed.at(location.clone()));
            for (other, branch) in self.places.lock().unwrap().values_mut().flatten() {
                if *other == location {
                    branch.clone_from(&now);
                }
            }
            let data = now.map_or_else(|| json!({}), |branch| json!({"branch": branch}));
            self.bus.publish(Event::new("vcs.branch.updated", data).at(location));
        }
    }
}
