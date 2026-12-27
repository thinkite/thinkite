//! Finds the files that tell the agent how to work, such as `AGENTS.md`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use globset::GlobBuilder;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};

use super::Turn;
use crate::config::Entry;
use crate::git::real;

/// Larger files are certainly not instructions.
const MAX_FILE: u64 = 512 * 1024;
const PATIENCE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Guide {
    pub path: String,
    pub content: String,
}

/// The pages that the settings of each folder name. They are fetched again when the settings change.
#[derive(Default)]
pub struct Pages(Mutex<HashMap<String, Known>>);

struct Known {
    entries: Arc<Vec<Entry>>,
    pages: HashMap<String, Guide>,
}

impl Pages {
    async fn of(&self, turn: &Turn) -> HashMap<String, Guide> {
        let folder = &turn.log.location.directory;
        let mut known = match self.0.lock().unwrap().get(folder) {
            Some(known) if Arc::ptr_eq(&known.entries, &turn.entries) => return known.pages.clone(),
            Some(known) => known.pages.clone(),
            None => HashMap::new(),
        };
        let wanted: HashSet<_> = named(turn).filter(|name| is_page(name)).cloned().collect();
        // What cannot be fetched now stays as it was.
        known.retain(|address, _| wanted.contains(address));
        if !wanted.is_empty() {
            known.extend(join_all(wanted.into_iter().map(fetch)).await.into_iter().flatten());
        }
        let new = Known { entries: turn.entries.clone(), pages: known.clone() };
        self.0.lock().unwrap().insert(folder.clone(), new);
        known
    }
}

async fn fetch(address: String) -> Option<(String, Guide)> {
    let get = async {
        let client = reqwest::Client::builder().timeout(PATIENCE).build()?;
        client.get(&address).send().await?.error_for_status()?.text().await
    };
    match get.await {
        Ok(content) => Some((address.clone(), Guide { path: address, content })),
        Err(error) => {
            tracing::warn!(%error, "cannot fetch instructions");
            None
        }
    }
}

fn is_page(name: &str) -> bool {
    name.starts_with("http://") || name.starts_with("https://")
}

/// What the settings name, in their order.
fn named(turn: &Turn) -> impl Iterator<Item = &String> {
    let lists = turn.entries.iter().filter_map(|entry| match entry {
        Entry::Document { info, .. } => info.instructions.as_ref(),
        Entry::Directory { .. } => None,
    });
    lists.flatten()
}

/// The user's own instructions, those of the project from the working folder upwards, and then what the settings name.
pub async fn all(turn: &Turn) -> Vec<Guide> {
    let pages = turn.engine.pages.of(turn).await;
    // A pattern may lead through many folders.
    tokio::task::block_in_place(|| files(turn, &pages))
}

fn files(turn: &Turn, pages: &HashMap<String, Guide>) -> Vec<Guide> {
    let paths = &turn.engine.paths;
    let claude = paths.switches.claude_prompt;
    let own = [Some(paths.config.join("AGENTS.md")), claude.then(|| paths.home.join(".claude/CLAUDE.md"))];
    let mut guides: Vec<Guide> = own.iter().flatten().find_map(|path| read(&real(path))).into_iter().collect();
    let (here, project, home) = (real(turn.here()), real(&turn.project.directory), real(&paths.home));
    let is_inside = paths.switches.project && here.starts_with(&project);
    if is_inside {
        let names = ["AGENTS.md", "CLAUDE.md"].into_iter().take(1 + usize::from(claude));
        let top = if here.starts_with(&home) { &home } else { &project };
        for folder in here.ancestors().take_while(|folder| folder.starts_with(top)) {
            guides.extend(names.clone().find_map(|name| read(&folder.join(name))));
        }
    }
    for name in named(turn) {
        if is_page(name) {
            guides.extend(pages.get(name).cloned());
            continue;
        }
        let path = name.strip_prefix("~/").map_or_else(|| PathBuf::from(name), |rest| paths.home.join(rest));
        let mut found: Vec<_> = if path.is_absolute() {
            match path.parent().zip(path.file_name()).filter(|(folder, _)| folder.is_dir()) {
                Some((folder, pattern)) => scan(folder, &pattern.to_string_lossy()),
                None => scan(Path::new("/"), &path.to_string_lossy()),
            }
        } else if is_inside {
            let folders = here.ancestors().take_while(|folder| folder.starts_with(&project));
            folders.flat_map(|folder| scan(folder, name)).collect()
        } else {
            scan(&paths.config, name)
        };
        found.sort();
        guides.extend(found.into_iter().filter_map(|path| read(&real(&path))));
    }
    let mut known = HashSet::new();
    guides.retain(|guide| known.insert(guide.path.clone()));
    guides
}

fn read(path: &Path) -> Option<Guide> {
    if !path.metadata().is_ok_and(|info| info.is_file() && info.len() <= MAX_FILE) {
        return None;
    }
    let content = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    Some(Guide { path: path.to_string_lossy().into_owned(), content })
}

/// The files below `folder` that fit `pattern`.
fn scan(folder: &Path, pattern: &str) -> Vec<PathBuf> {
    let mut folder = folder.to_owned();
    let mut parts = pattern.split('/').filter(|part| !part.is_empty() && *part != ".").peekable();
    while let Some(part) = parts.next_if(|part| !part.contains(['*', '?', '[', '{'])) {
        folder.push(part);
    }
    let rest: Vec<_> = parts.collect();
    if rest.is_empty() {
        return Vec::from_iter(folder.is_file().then_some(folder));
    }
    let Ok(glob) = GlobBuilder::new(&rest.join("/")).literal_separator(true).build() else { return vec![] };
    let glob = glob.compile_matcher();
    let depth = (!rest.iter().any(|part| part.contains("**"))).then_some(rest.len());
    let files = WalkBuilder::new(&folder).standard_filters(false).max_depth(depth).build().flatten();
    let fits = |path: &PathBuf| path.strip_prefix(&folder).is_ok_and(|path| glob.is_match(path)) && path.is_file();
    files.map(ignore::DirEntry::into_path).filter(fits).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns() {
        let folder = std::env::temp_dir().join(crate::id::ascending("thinkite-guides"));
        for file in ["a.md", "b.txt", "docs/c.md", "docs/deep/d.md", "docs/.hidden.md"] {
            std::fs::create_dir_all(folder.join(file).parent().unwrap()).unwrap();
            std::fs::write(folder.join(file), "").unwrap();
        }
        let found = |pattern: &str| {
            let mut found = scan(&folder, pattern);
            found.sort();
            let name = |path: &PathBuf| path.strip_prefix(&folder).unwrap().to_string_lossy().into_owned();
            found.iter().map(name).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(found("a.md"), "a.md");
        assert_eq!(found("./*.md"), "a.md");
        assert_eq!(found("docs/*.md"), "docs/.hidden.md docs/c.md");
        assert_eq!(found("**/*.md"), "a.md docs/.hidden.md docs/c.md docs/deep/d.md");
        assert_eq!(found("{a.md,docs/**/d.md}"), "a.md docs/deep/d.md");
        assert_eq!(found("nothing/*"), "");
        assert_eq!(found("docs"), "");
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
