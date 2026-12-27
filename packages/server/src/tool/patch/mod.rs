//! Changes several files at once. Some models do this better than single edits.

mod format;

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use indexmap::{IndexMap, IndexSet};
use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{Kind, Target, outside};
use super::write::{BOM, NOT_UTF8, allow, save};
use super::{Call, Failure, Output, Tool, diff};
use crate::lock::Locks;
use crate::permission::Wish;
use format::Hunk;

#[derive(Deserialize)]
#[serde(rename = "object")]
#[serde(rename_all = "camelCase")]
struct Input {
    patch_text: String,
}

pub struct Patch {
    pub(super) locks: Arc<Locks<PathBuf>>,
}

/// What happens to one file.
struct Change {
    status: &'static str,
    target: Target,
    to: Option<Target>,
    before: String,
    /// Nothing if the file goes away.
    after: Option<String>,
    bom: bool,
}

impl Change {
    /// Where the file is afterwards.
    fn place(&self) -> &Target {
        self.to.as_ref().unwrap_or(&self.target)
    }

    /// The change as the user sees it. A later one may have changed the file again, to `now`.
    fn shown(&self, now: Option<&String>) -> Value {
        let after = now.or(self.after.as_ref()).map_or("", String::as_str);
        let mut shown = diff::of(&self.target.path.to_string_lossy(), &self.before, after);
        shown["file"] = self.place().name.as_str().into();
        shown["patch"] = diff::outdent(shown["patch"].as_str().unwrap_or_default()).into();
        shown["status"] = self.status.into();
        shown
    }

    async fn apply(&self) -> Result<(), String> {
        let name = &self.target.name;
        let Some(after) = &self.after else {
            let removed = tokio::fs::remove_file(&self.target.path).await;
            return removed.map_err(|error| format!("Failed to delete {name}: {}", reason(&error)));
        };
        let Some(to) = &self.to else {
            let saved = save(&self.target.path, self.bom, after).await;
            return saved.map_err(|error| format!("Failed to write {name}: {}", reason(&error)));
        };
        // On a Mac both names can be the same file, which would be gone if the old name was removed.
        let lower = |target: &Target| target.path.to_string_lossy().to_lowercase();
        let recased = lower(&self.target) == lower(to) && self.target.path.is_file() && to.path.exists();
        let written = if recased { &self.target } else { to };
        let saved = save(&written.path, self.bom, after).await;
        saved.map_err(|error| format!("Failed to write {}: {}", to.name, reason(&error)))?;
        if recased {
            let renamed = tokio::fs::rename(&self.target.path, &to.path).await;
            return renamed.map_err(|error| format!("Failed to rename {name}: {}", reason(&error)));
        }
        let removed = tokio::fs::remove_file(&self.target.path).await;
        removed.map_err(|error| format!("Wrote {} but failed to remove {name}: {}", to.name, reason(&error)))
    }
}

fn reason(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => "file does not exist".to_owned(),
        std::io::ErrorKind::IsADirectory => "path is a directory".to_owned(),
        _ => error.to_string(),
    }
}

/// A text and whether it began with a byte order mark.
fn split(text: &str) -> (bool, &str) {
    let rest = text.trim_start_matches(BOM);
    (rest.len() != text.len(), rest)
}

/// The files as the changes before this one leave them. Nothing stands for one that is gone.
type Files = IndexMap<PathBuf, Option<(bool, String)>>;

async fn read(files: &Files, target: &Target, strict: bool) -> Result<(bool, String), String> {
    if let Some(known) = files.get(&target.path) {
        return known.clone().ok_or_else(|| "file does not exist".to_owned());
    }
    let bytes = tokio::fs::read(&target.path).await.map_err(|error| reason(&error))?;
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) if strict => return Err(NOT_UTF8.to_owned()),
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    };
    let (bom, text) = split(&text);
    Ok((bom, text.to_owned()))
}

async fn resolve(call: &Call<'_>, path: &str) -> Result<Target, Failure> {
    let target = Target::new(call.turn, path, call.turn.here(), Kind::File);
    if let Some(wish) = outside(std::slice::from_ref(&target)) {
        let metadata = json!({"filepath": target.path, "parentDir": target.outside});
        call.ask(Wish { metadata: Some(metadata), ..wish }).await?;
    }
    Ok(target)
}

/// Works out one change. Nothing is written yet.
async fn prepare(call: &Call<'_>, hunk: Hunk, files: &mut Files) -> Result<Change, Failure> {
    let failed = |problem: String| Failure::new(format!("patch verification failed: {problem}"));
    let (Hunk::Add { path, .. } | Hunk::Delete { path } | Hunk::Update { path, .. }) = &hunk;
    let target = resolve(call, path).await?;
    let change = match hunk {
        Hunk::Add { contents, .. } => {
            let (bom, text) = split(&contents);
            let after = Some(text.to_owned());
            Change { status: "added", target, to: None, before: String::new(), after, bom }
        }
        Hunk::Delete { .. } => {
            let before = read(files, &target, false).await;
            let (_, before) = before.map_err(|why| failed(format!("Failed to delete {}: {why}", target.name)))?;
            Change { status: "deleted", target, to: None, before, after: None, bom: false }
        }
        Hunk::Update { path, to, chunks } => {
            let before = read(files, &target, true).await;
            let failure = |why| failed(format!("Failed to read file to update {}: {why}", target.path.display()));
            let (had_bom, before) = before.map_err(failure)?;
            let after = format::change(&path, &chunks, &before).map_err(failed)?;
            let (bom, after) = split(&after);
            let to = match to {
                Some(to) => Some(resolve(call, &to).await?).filter(|to| to.path != target.path),
                None => None,
            };
            let after = Some(after.to_owned());
            Change { status: "modified", target, to, before, after, bom: had_bom || bom }
        }
    };
    files.insert(change.target.path.clone(), None);
    files.insert(change.place().path.clone(), change.after.clone().map(|after| (change.bom, after)));
    Ok(change)
}

#[async_trait]
impl Tool for Patch {
    fn name(&self) -> &'static str {
        "patch"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { patch_text } = call.arguments(self.name(), input)?;
        if patch_text.is_empty() {
            return Err(Failure::new("patchText is required"));
        }
        let hunks = format::parse(&patch_text);
        let hunks = hunks.map_err(|problem| Failure::new(format!("patch verification failed: {problem}")))?;
        if hunks.is_empty() {
            return Err(Failure::new("patch rejected: empty patch"));
        }
        // Everybody takes the locks in the same order, so that nobody waits for each other.
        let paths = hunks.iter().flat_map(|hunk| match hunk {
            Hunk::Add { path, .. } | Hunk::Delete { path } => [Some(path), None],
            Hunk::Update { path, to, .. } => [Some(path), to.as_ref()],
        });
        let place = |path: &String| Target::new(call.turn, path, call.turn.here(), Kind::File).path;
        let places: std::collections::BTreeSet<_> = paths.flatten().map(place).collect();
        let mut turns = vec![];
        for place in places {
            turns.push(self.locks.lock(place).await);
        }

        let (mut changes, mut files) = (vec![], Files::new());
        for hunk in hunks {
            changes.push(prepare(call, hunk, &mut files).await?);
        }
        let shown: Vec<_> = changes.iter().map(|change| change.shown(None)).collect();
        let names: Vec<_> = changes
            .iter()
            .flat_map(|change| [Some(&change.target), change.to.as_ref()])
            .flatten()
            .map(|target| target.name.clone())
            .collect();
        let patches: String =
            shown.iter().map(|file| format!("{}\n", file["patch"].as_str().unwrap_or_default())).collect();
        let metadata = json!({"filepath": names.join(", "), "diff": patches, "files": shown});
        let resources = names.into_iter().collect::<IndexSet<_>>().into_iter().collect();
        let wish = Wish { action: "edit", resources, save: vec!["*".to_owned()], metadata: Some(metadata) };
        allow(call, self.name(), wish).await?;

        let mut done: Vec<&str> = vec![];
        for change in &changes {
            change.apply().await.map_err(|problem| match done.is_empty() {
                true => Failure::new(problem),
                false => Failure::new(format!("{problem}. Completed before failure: {}", done.join(", "))),
            })?;
            done.push(&change.place().name);
        }
        let now = |change: &Change| {
            let (_, text) = files.get(&change.place().path)?.as_ref()?;
            change.after.is_some().then_some(text)
        };
        let shown: Vec<_> = changes.iter().map(|change| change.shown(now(change))).collect();
        let lines = changes.iter().map(|change| {
            let sign = match change.status {
                "added" => 'A',
                "deleted" => 'D',
                _ => 'M',
            };
            format!("\n{sign} {}", change.place().name)
        });
        let text = format!("Success. Updated the following files:{}", lines.collect::<String>());
        Ok(Output::text(text).with("files", shown))
    }
}
