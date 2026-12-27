//! Finds files by name or content, the way ripgrep does.

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use globset::{GlobBuilder, GlobMatcher};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::WalkBuilder;
use serde::de::Error;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use super::files::{Kind, Target, outside};
use super::{Call, Failure, Output, Tool, given};
use crate::permission::Wish;
use crate::project::relative;

const LIMIT: usize = 100;
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_LINE: usize = 2_000;
const MAX_MATCHES: usize = 100;

/// Runs a search outside the async tasks. It stops looking when nobody waits for it any more.
async fn search<T: Send + 'static>(work: impl FnOnce(&AtomicBool) -> T + Send + 'static) -> Result<T, Failure> {
    struct Stop(Arc<AtomicBool>);
    impl Drop for Stop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }
    let stop = Stop(Arc::default());
    let flag = stop.0.clone();
    match tokio::time::timeout(TIMEOUT, tokio::task::spawn_blocking(move || work(&flag))).await {
        Ok(Ok(found)) => Ok(found),
        Ok(Err(_)) => Err(Failure::new("The search failed")),
        Err(_) => Err(Failure::new(format!(
            "Search timed out after {} seconds. Consider using a more specific path or pattern.",
            TIMEOUT.as_secs()
        ))),
    }
}

/// A pattern like in `.gitignore`: without a slash it fits names in every folder.
fn glob(what: &str, given: &str) -> Result<GlobMatcher, Failure> {
    let pattern = match given.strip_prefix('/') {
        Some(rest) => rest.to_owned(),
        None if given.contains('/') => given.to_owned(),
        None => format!("**/{given}"),
    };
    let glob = GlobBuilder::new(&pattern).literal_separator(true).build();
    let glob = glob.map_err(|error| Failure::new(format!("Invalid glob in {what} '{given}': {}", error.kind())))?;
    Ok(glob.compile_matcher())
}

fn files(root: &Path, hidden: bool) -> impl Iterator<Item = PathBuf> {
    let walk = WalkBuilder::new(root)
        .hidden(!hidden)
        .require_git(false)
        .filter_entry(|entry| entry.file_name() != ".git")
        .sort_by_file_path(Path::cmp)
        .build();
    walk.flatten().filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file())).map(ignore::DirEntry::into_path)
}

async fn approve(call: &Call<'_>, name: &str, target: &Target, pattern: &str, metadata: Value) -> Result<(), Failure> {
    if let Some(wish) = outside(std::slice::from_ref(target)) {
        call.ask(wish).await?;
    }
    let (resources, save) = (vec![pattern.to_owned()], vec!["*".to_owned()]);
    call.ask(Wish { action: name, resources, save, metadata: Some(metadata) }).await
}

fn cut_note(shown: usize) -> String {
    format!("(Results are truncated: showing first {shown} results. Consider using a more specific path or pattern.)")
}

fn no_folder(path: &str) -> Failure {
    Failure::new(format!("Search path does not exist: {path}"))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct GlobInput {
    pattern: String,
    path: Option<String>,
    hidden: Option<bool>,
    limit: Option<usize>,
}

pub struct Glob;

#[async_trait]
impl Tool for Glob {
    fn name(&self) -> &'static str {
        "glob"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let GlobInput { pattern, path, hidden, limit } = call.arguments(self.name(), input)?;
        let root = path.clone().unwrap_or_else(|| ".".to_owned());
        let target = Target::new(call.turn, &root, call.turn.here(), Kind::Folder);
        let metadata = given(json!({"root": root, "path": path, "hidden": hidden, "limit": limit}));
        approve(call, self.name(), &target, &pattern, metadata).await?;
        let info = target.path.metadata().map_err(|_| no_folder(&root))?;
        if !info.is_dir() {
            return Err(Failure::new(format!("Search path is not a directory: {root}")));
        }
        let matcher = glob("pattern", &pattern)?;
        let limit = limit.unwrap_or(LIMIT);
        let mut found: Vec<PathBuf> = search(move |stop| {
            let root = target.path;
            let fits = |file: &PathBuf| file.strip_prefix(&root).is_ok_and(|name| matcher.is_match(name));
            files(&root, hidden == Some(true))
                .take_while(|_| !stop.load(Ordering::Relaxed))
                .filter(fits)
                .take(limit + 1)
                .collect()
        })
        .await?;
        let truncated = found.len() > limit;
        found.truncate(limit);
        let here = Path::new(call.turn.here());
        let value = || found.iter().map(|file| entry(here, file)).collect();
        let mut lines: Vec<_> = found.iter().map(|file| file.to_string_lossy().into_owned()).collect();
        if lines.is_empty() {
            lines.push("No files found".to_owned());
        }
        if truncated {
            lines.extend([String::new(), cut_note(found.len())]);
        }
        let output = Output::text(lines.join("\n")).with("count", found.len()).with("truncated", truncated);
        Ok(output.giving(call, value))
    }
}

/// A file for a script.
fn entry(here: &Path, file: &Path) -> Value {
    json!({"path": relative(here, file), "type": "file"})
}

#[derive(Deserialize)]
#[serde(rename = "object", rename_all = "camelCase")]
struct GrepInput {
    #[serde(deserialize_with = "not_empty")]
    pattern: String,
    path: Option<String>,
    include: Option<String>,
    literal: Option<bool>,
    case_sensitive: Option<bool>,
    limit: Option<usize>,
}

fn not_empty<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    let text = String::deserialize(input)?;
    if text.is_empty() { Err(D::Error::custom("Pattern must not be empty")) } else { Ok(text) }
}

struct Match {
    file: PathBuf,
    line: u64,
    /// Where the line starts in the file.
    offset: u64,
    text: String,
    /// Where the pattern is in this line.
    places: Vec<(String, Range<usize>)>,
}

pub struct Grep;

#[async_trait]
impl Tool for Grep {
    fn name(&self) -> &'static str {
        "grep"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let GrepInput { pattern, path, include, literal, case_sensitive, limit } =
            call.arguments(self.name(), input)?;
        let root = path.clone().unwrap_or_else(|| ".".to_owned());
        let target = Target::new(call.turn, &root, call.turn.here(), Kind::Any);
        let metadata = given(json!({
            "root": ".", "path": path, "include": include, "literal": literal, "caseSensitive": case_sensitive,
            "limit": limit,
        }));
        approve(call, self.name(), &target, &pattern, metadata).await?;
        target.path.metadata().map_err(|_| no_folder(&root))?;
        let include = include.map(|pattern| glob("include", &pattern)).transpose()?;
        let matcher = RegexMatcherBuilder::new()
            .case_insensitive(case_sensitive == Some(false))
            .fixed_strings(literal == Some(true))
            .line_terminator(Some(b'\n'))
            .build(&pattern)
            .map_err(|error| Failure::new(format!("Invalid regex pattern: {error}")))?;
        let limit = limit.unwrap_or(LIMIT);
        let mut found = search(move |stop| {
            let mut found = vec![];
            let root = target.path;
            let fits = |file: &PathBuf| {
                let name = file.strip_prefix(&root).unwrap_or(file);
                include.as_ref().is_none_or(|include| include.is_match(name))
            };
            for file in files(&root, true).filter(fits) {
                if found.len() > limit || stop.load(Ordering::Relaxed) {
                    break;
                }
                look(&matcher, &file, limit + 1, &mut found);
            }
            found
        })
        .await?;
        let truncated = found.len() > limit;
        found.truncate(limit);
        let (text, truncated) = show(&found, truncated, call.turn.room().bytes);
        let here = Path::new(call.turn.here());
        let value = |one: &Match| {
            let submatch =
                |(text, place): &(String, Range<usize>)| json!({"text": text, "start": place.start, "end": place.end});
            json!({
                "entry": entry(here, &one.file), "line": one.line, "offset": one.offset, "text": one.text,
                "submatches": one.places.iter().map(submatch).collect::<Vec<_>>(),
            })
        };
        let output = Output::text(text).with("matches", found.len()).with("truncated", truncated);
        Ok(output.giving(call, || found.iter().map(value).collect()))
    }
}

/// Adds the matches in a file. Files that cannot be read or are not text are passed over.
fn look(matcher: &RegexMatcher, file: &Path, limit: usize, found: &mut Vec<Match>) {
    let mut searcher = SearcherBuilder::new().binary_detection(BinaryDetection::quit(0)).build();
    let _ = searcher.search_path(matcher, file, Lines { matcher, file, limit, found });
}

struct Lines<'a> {
    matcher: &'a RegexMatcher,
    file: &'a Path,
    limit: usize,
    found: &'a mut Vec<Match>,
}

impl Sink for Lines<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _: &Searcher, line: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        let mut places = vec![];
        let _ = self.matcher.find_iter(line.bytes(), |place| {
            let text = String::from_utf8_lossy(&line.bytes()[place]).into_owned();
            places.push((text, place.start()..place.end()));
            places.len() < MAX_MATCHES
        });
        let first = places.first().map_or(0, |(_, place)| place.start);
        self.found.push(Match {
            file: self.file.to_owned(),
            line: line.line_number().unwrap_or_default(),
            offset: line.absolute_byte_offset(),
            text: excerpt(&String::from_utf8_lossy(line.bytes()), first),
            places,
        });
        Ok(self.found.len() < self.limit)
    }
}

/// Of a long line, the part around the first match.
fn excerpt(line: &str, first: usize) -> String {
    let length = line.chars().count();
    if length <= MAX_LINE {
        return line.to_owned();
    }
    let first = line.get(..first).map_or(0, |before| before.chars().count());
    let start = first.saturating_sub(MAX_LINE / 2).min(length - MAX_LINE);
    let shown: String = line.chars().skip(start).take(MAX_LINE).collect();
    let (before, after) = (if start > 0 { "..." } else { "" }, if start + MAX_LINE < length { "..." } else { "" });
    format!("{before}{shown}{after}")
}

fn show(found: &[Match], truncated: bool, most: usize) -> (String, bool) {
    if found.is_empty() {
        return ("No matches found".to_owned(), truncated);
    }
    let mut text = format!("Found {} matches", found.len());
    let room = most.saturating_sub(cut_note(found.len()).len() + 2);
    let mut file: Option<&Path> = None;
    let mut shown = 0;
    for one in found {
        let mut next = String::new();
        if file != Some(&one.file) {
            next = format!("{}\n{}:", if file.is_some() { "\n" } else { "" }, one.file.display());
        }
        let many = one.places.len() > 1 && one.text.chars().count() > MAX_LINE;
        let note = match one.places.len() {
            count if many && count < MAX_MATCHES => format!(" ({count} matches, showing the first)"),
            count if many => format!(" ({count}+ matches, showing the first)"),
            _ => String::new(),
        };
        next.push_str(&format!("\n  Line {}{note}: {}", one.line, one.text));
        if text.len() + next.len() > room {
            break;
        }
        text.push_str(&next);
        file = Some(&one.file);
        shown += 1;
    }
    let truncated = truncated || shown < found.len();
    if truncated {
        text.push_str(&format!("\n\n{}", cut_note(shown)));
    }
    (text, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        assert!(glob("", "*.rs").unwrap().is_match("a/b.rs"));
        assert!(!glob("", "src/*.rs").unwrap().is_match("src/a/b.rs"));
        assert!(glob("", "src/**/*.{rs,ts}").unwrap().is_match("src/a/b.ts"));
    }

    #[test]
    fn long_lines_show_the_match() {
        let line = format!("{}hit{}", "a".repeat(5_000), "b".repeat(5_000));
        let shown = excerpt(&line, 5_000);
        assert!(shown.contains("hit") && shown.starts_with("...a") && shown.ends_with("b..."));
    }
}
