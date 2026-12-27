//! Finds files by a part of their name, for whoever types only a few letters.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ignore::{WalkBuilder, WalkState};
use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};
use serde::{Deserialize, Serialize};

/// A list older than this is still used, but a new one is made meanwhile.
const FRESH: Duration = Duration::from_secs(10);
/// Lists that nobody asked for in this time are dropped.
const KEPT: Duration = Duration::from_secs(5 * 60);
/// A folder without a repository may be the whole disk.
const MAX_FILES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = r#""file" | "directory""#, rename_all = "lowercase")]
pub enum Kind {
    File,
    Directory,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Found {
    path: String,
    #[serde(rename = "type")]
    kind: Kind,
}

/// The paths in the folders that were searched lately. Those of folders end in a slash.
#[derive(Default)]
pub struct Finder {
    lists: Arc<Mutex<HashMap<PathBuf, List>>>,
}

struct List {
    paths: Arc<Vec<String>>,
    made: Instant,
    used: Instant,
    renewing: bool,
}

impl Finder {
    pub async fn find(
        &self,
        folder: &Path,
        limited: bool,
        query: String,
        kind: Option<Kind>,
        limit: usize,
    ) -> anyhow::Result<Vec<Found>> {
        let paths = self.paths(folder.to_owned(), limited).await?;
        Ok(tokio::task::spawn_blocking(move || best(&paths, query.trim(), kind, limit)).await?)
    }

    async fn paths(&self, folder: PathBuf, limited: bool) -> anyhow::Result<Arc<Vec<String>>> {
        let known = {
            let mut lists = self.lists.lock().unwrap();
            lists.retain(|other, list| *other == folder || list.used.elapsed() < KEPT);
            lists.get_mut(&folder).map(|list| {
                list.used = Instant::now();
                let is_old = list.made.elapsed() >= FRESH && !std::mem::replace(&mut list.renewing, true);
                (list.paths.clone(), is_old)
            })
        };
        if let Some((paths, false)) = known {
            return Ok(paths);
        }
        let lists = self.lists.clone();
        let renew = tokio::task::spawn_blocking(move || {
            let now = Instant::now();
            let paths = Arc::new(collect(&folder, if limited { MAX_FILES } else { usize::MAX }));
            let list = List { paths: paths.clone(), made: Instant::now(), used: now, renewing: false };
            lists.lock().unwrap().insert(folder, list);
            paths
        });
        match known {
            Some((paths, _)) => Ok(paths),
            None => Ok(renew.await?),
        }
    }
}

/// All files that git would not ignore, and the folders they are in.
fn collect(root: &Path, most: usize) -> Vec<String> {
    let found = Mutex::new(vec![]);
    let kept = |entry: &ignore::DirEntry| entry.file_name() != ".git";
    let walk = WalkBuilder::new(root).hidden(false).require_git(false).filter_entry(kept).build_parallel();
    walk.run(|| {
        Box::new(|entry| {
            let Ok(entry) = entry else { return WalkState::Continue };
            if entry.file_type().is_some_and(|kind| !kind.is_dir())
                && let Ok(path) = entry.path().strip_prefix(root)
            {
                let mut found = found.lock().unwrap();
                found.push(path.to_string_lossy().into_owned());
                if found.len() >= most {
                    return WalkState::Quit;
                }
            }
            WalkState::Continue
        })
    });
    let mut files = found.into_inner().unwrap();
    let folders = |file: &String| file.match_indices('/').map(|(at, _)| file[..=at].to_owned()).collect::<Vec<_>>();
    let folders: BTreeSet<_> = files.iter().flat_map(folders).collect();
    files.sort();
    files.extend(folders);
    files.shrink_to_fit();
    files
}

fn best(paths: &[String], query: &str, kind: Option<Kind>, limit: usize) -> Vec<Found> {
    let kind_of = |path: &str| if path.ends_with('/') { Kind::Directory } else { Kind::File };
    let candidates = paths.iter().filter(|path| kind.is_none_or(|kind| kind == kind_of(path)));
    let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let mut buffer = vec![];
    let mut scored: Vec<_> = candidates
        .filter_map(|path| Some((pattern.score(Utf32Str::new(path, &mut buffer), &mut matcher)?, path)))
        .collect();
    scored.sort_by_key(|(score, path)| (std::cmp::Reverse(*score), path.len()));
    let found = scored.into_iter().take(limit);
    found.map(|(_, path)| Found { path: path.clone(), kind: kind_of(path) }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_name_counts_more_than_the_folder() {
        let paths = ["main/deep/other.rs", "src/lib.rs", "src/main.rs", "src/main/", "tests/domain.rs"];
        let paths = paths.map(str::to_owned);
        let find = |query, kind, limit| {
            best(&paths, query, kind, limit).into_iter().map(|found| found.path).collect::<Vec<_>>()
        };
        assert_eq!(find("main.rs", Some(Kind::File), 1), ["src/main.rs"]);
        assert_eq!(find("srlib", None, 5), ["src/lib.rs"]);
        assert_eq!(find("main", Some(Kind::Directory), 5), ["src/main/"]);
        assert!(find("zzz", None, 5).is_empty());
    }
}
