//! Tells when git may say something new about a folder: after the agent's edits, and after what the user does elsewhere,
//! such as a commit or a switch to another branch.

use std::path::{Component, Path};
use std::time::Duration;

use futures_util::{Stream, stream};
use notify_debouncer_mini::notify::RecursiveMode;
use notify_debouncer_mini::{DebounceEventResult, DebouncedEventBatch, new_debouncer};
use tokio::sync::mpsc;
use tokio::time::{Instant, interval_at};

use crate::git::real;

/// An edit or a checkout writes many files at once.
const QUIET: Duration = Duration::from_millis(500);
/// Something is said this often in any case, for what is not watched: a worktree has its `.git` somewhere else, and any
/// folder can become a repository.
const BEAT: Duration = Duration::from_mins(1);

/// Whether a file never matters by itself. Git writes the index and locks whenever somebody only looks.
fn is_noise(path: &Path) -> bool {
    let mut parts = path.components().skip_while(|part| part.as_os_str() != ".git").skip(1);
    if let Some(Component::Normal(first)) = parts.next() {
        let is_lock = path.extension().is_some_and(|extension| extension == "lock");
        return is_lock || first == "index" || first == "objects" || first == "logs";
    }
    path.components().any(|part| part.as_os_str() == "node_modules")
}

/// Whether git has something to say about `folder`. A repository that holds the home folder is too much to watch.
fn is_worth_watching(folder: &Path, home: &Path) -> bool {
    folder.ancestors().take_while(|above| !home.starts_with(above)).any(|above| above.join(".git").exists())
}

/// Ends the watching when it is dropped.
pub fn of(folder: &Path, home: &Path) -> impl Stream<Item = ()> + Send + use<> {
    let folder = real(folder);
    let is_watched = is_worth_watching(&folder, &real(home));
    let (tell, changes) = mpsc::channel(1);
    let root = folder.clone();
    let watcher = new_debouncer(QUIET, move |events: DebounceEventResult| {
        let concerns = |path: &Path| !is_noise(path.strip_prefix(&root).unwrap_or(path));
        // Without a list of files anything may have changed.
        if !matches!(events, Ok(DebouncedEventBatch::Events(events)) if !events.iter().any(|event| concerns(&event.path)))
        {
            // If one waits already, it stands for this one as well.
            let _ = tell.try_send(());
        }
    });
    let watcher = watcher.and_then(|mut watcher| {
        if is_watched {
            watcher.watcher().watch(&folder, RecursiveMode::Recursive)?;
        }
        Ok(watcher)
    });
    if let Err(error) = &watcher {
        tracing::warn!(folder = %folder.display(), %error, "cannot watch a folder");
    }
    let beat = interval_at(Instant::now() + BEAT, BEAT);
    stream::unfold((watcher.ok(), changes, beat), async |(watcher, mut changes, mut beat)| {
        tokio::select! {
            Some(()) = changes.recv() => {}
            _ = beat.tick() => {}
        }
        Some(((), (watcher, changes, beat)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise() {
        for path in [
            ".git/index",
            ".git/objects/ab/cd",
            ".git/logs/HEAD",
            ".git/HEAD.lock",
            ".git/refs/heads/main.lock",
            "node_modules",
            "node_modules/a/b.js",
            "packages/a/node_modules/b.js",
        ] {
            assert!(is_noise(Path::new(path)), "{path}");
        }
        for path in [
            "",
            "a.txt",
            "Cargo.lock",
            "logs/a",
            ".git/HEAD",
            ".git/refs/heads/main",
            ".git",
            "src/index",
            ".gitignore",
        ] {
            assert!(!is_noise(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn only_repositories_are_watched() {
        let home = std::env::temp_dir().join(crate::id::ascending("thinkite-home"));
        for folder in ["project/.git", "project/src", "notes"] {
            std::fs::create_dir_all(home.join(folder)).unwrap();
        }
        let is_watched = |folder: &str| is_worth_watching(&home.join(folder), &home);
        assert!(is_watched("project") && is_watched("project/src"));
        assert!(!is_watched("notes") && !is_watched(""));
        // Some keep their settings in a repository that is the home folder.
        std::fs::create_dir(home.join(".git")).unwrap();
        assert!(!is_watched("notes") && !is_watched(""));
        assert!(is_watched("project"));
        std::fs::remove_dir_all(home).unwrap();
    }
}
