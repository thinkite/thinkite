//! Changes files.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{Kind, Target, outside};
use super::{Call, Failure, Output, Tool, diff};
use crate::agent;
use crate::lock::Locks;
use crate::permission::{Refusal, Wish};

pub(super) const BOM: char = '\u{feff}';
/// How many lines are shown when the text to replace is not in the file, and how much of each.
const HINT_LINES: usize = 12;
const HINT_WIDTH: usize = 200;
pub(super) const NOT_UTF8: &str = "file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not \
     UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first";

async fn approve(call: &Call<'_>, tool: &str, target: &Target, diff: Option<Value>) -> Result<(), Failure> {
    let metadata = diff.map(|diff| json!({"files": [diff]}));
    let (resources, save) = (vec![target.name.clone()], vec!["*".to_owned()]);
    allow(call, tool, Wish { action: "edit", resources, save, metadata }).await
}

/// Asks whether files may be changed.
pub(super) async fn allow(call: &Call<'_>, tool: &str, wish: Wish<'_>) -> Result<(), Failure> {
    let turn = call.turn;
    match turn.engine.permissions.ask(&call.asker, wish).await? {
        Err(Refusal::Forbidden(_)) if turn.agent.id == agent::PLAN => {
            let plans = agent::plans(&turn.engine.paths.home);
            let text = format!("Cannot use {tool} to modify files outside the Plan directory: {}", plans.display());
            Err(Failure::new(text))
        }
        answer => answer.map_err(|refusal| call.refused(refusal)),
    }
}

pub(super) async fn save(path: &Path, bom: bool, text: &str) -> std::io::Result<()> {
    if let Some(folder) = path.parent() {
        tokio::fs::create_dir_all(folder).await?;
    }
    let bytes = if bom { format!("{BOM}{text}") } else { text.to_owned() };
    tokio::fs::write(path, bytes).await
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct WriteInput {
    path: String,
    content: String,
}

pub struct Write {
    pub(super) locks: Arc<Locks<PathBuf>>,
}

#[async_trait]
impl Tool for Write {
    fn name(&self) -> &'static str {
        "write"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let WriteInput { path, content } = call.arguments(self.name(), input)?;
        let target = Target::new(call.turn, &path, call.turn.here(), Kind::File);
        let _turn = self.locks.lock(target.path.clone()).await;
        if let Some(wish) = outside(std::slice::from_ref(&target)) {
            call.ask(wish).await?;
        }
        let before = tokio::fs::read(&target.path).await.ok();
        let old = before.as_deref().map(String::from_utf8_lossy).unwrap_or_default();
        let had_bom = old.starts_with(BOM);
        let new = content.strip_prefix(BOM).unwrap_or(&content);
        approve(call, self.name(), &target, Some(diff::of(&target.name, old.strip_prefix(BOM).unwrap_or(&old), new)))
            .await?;
        let saved = save(&target.path, had_bom || content.starts_with(BOM), new).await;
        saved.map_err(|_| Failure::new(format!("Unable to write {path}")))?;
        let done = if before.is_some() { "Wrote" } else { "Created" };
        Ok(Output::text(format!("{done} file successfully: {}", target.name)))
    }
}

#[derive(Deserialize)]
#[serde(rename = "object")]
#[serde(rename_all = "camelCase")]
struct EditInput {
    path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
}

pub struct Edit {
    pub(super) locks: Arc<Locks<PathBuf>>,
}

#[async_trait]
impl Tool for Edit {
    fn name(&self) -> &'static str {
        "edit"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let EditInput { path, old_string: old, new_string: new, replace_all } = call.arguments(self.name(), input)?;
        let all = replace_all == Some(true);
        if old == new {
            return Err(Failure::new("No changes to apply: oldString and newString are identical."));
        }
        if old.is_empty() {
            return Err(Failure::new("oldString must not be empty. Use write to create or overwrite a file."));
        }
        let target = Target::new(call.turn, &path, call.turn.here(), Kind::File);
        let _turn = self.locks.lock(target.path.clone()).await;
        if let Some(wish) = outside(std::slice::from_ref(&target)) {
            call.ask(wish).await?;
        }
        let bytes = tokio::fs::read(&target.path).await.map_err(|error| {
            Failure::new(match error.kind() {
                std::io::ErrorKind::NotFound => format!("File not found: {path}"),
                std::io::ErrorKind::IsADirectory => format!("Path is a directory, not a file: {path}"),
                _ => format!("Unable to edit {path}"),
            })
        })?;
        let Ok(text) = String::from_utf8(bytes) else {
            return Err(Failure::new(format!("Unable to edit {path}: {NOT_UTF8}")));
        };
        let source = text.strip_prefix(BOM).unwrap_or(&text);
        let only_endings = old.replace('\r', "") == new.replace('\r', "");
        let found = if only_endings { exact(source, &old) } else { find(source, &old) };
        let count = found.len();
        let chosen = if all { &found[..] } else { &found[..count.min(1)] };
        let mut changed = String::new();
        let mut done = 0;
        for place in chosen {
            changed.push_str(&source[done..place.start]);
            match only_endings {
                true => changed.push_str(&new),
                false => changed.push_str(&with_endings(&new, &source[place.clone()], source)),
            }
            done = place.end;
        }
        changed.push_str(&source[done..]);

        let clear = count == 1 || (all && count > 0);
        let diff = clear.then(|| diff::of(&target.name, source, &changed));
        approve(call, self.name(), &target, diff.clone()).await?;
        let refusal = if count == 0 {
            let hint = if call.may("read", &target.name).await { hint(source, &old, &new) } else { None };
            let hint = hint.map(|hint| format!("\n\n{hint}")).unwrap_or_default();
            Some(format!(
                "Could not find oldString in {path}. It must match exactly, including whitespace and indentation.{hint}"
            ))
        } else if !clear {
            Some(format!(
                "Found {count} matches for oldString, but expected exactly one. Add more surrounding context to make \
                 oldString unique, or set replaceAll to true to replace every occurrence."
            ))
        } else if changed == source && only_endings {
            Some(format!("No changes to apply: {path} already has those line endings."))
        } else if changed == source {
            Some(format!(
                "No changes to apply: the edit leaves {path} unchanged. Line endings follow the file; to change them, \
                 write \\r explicitly in oldString or newString."
            ))
        } else {
            None
        };
        if let Some(refusal) = refusal {
            return Err(Failure::new(refusal));
        }
        let saved = save(&target.path, text.starts_with(BOM), &changed).await;
        saved.map_err(|_| Failure::new(format!("Unable to edit {path}")))?;
        let plural = if count == 1 { "" } else { "s" };
        let output = Output::text(format!("Edited {} ({count} replacement{plural})", target.name));
        Ok(output.with("files", json!([diff])))
    }
}

type Place = std::ops::Range<usize>;

/// Quotes, dashes and spaces the way a keyboard types them.
pub(super) fn typed(c: char) -> char {
    match c {
        '‘' | '’' | '‚' | '‛' => '\'',
        '“' | '”' | '„' | '‟' => '"',
        '‐' | '‑' | '‒' | '–' | '—' | '―' | '−' => '-',
        '\u{a0}' | '\u{2002}'..='\u{200a}' | '\u{202f}' | '\u{205f}' | '\u{3000}' => ' ',
        c => c,
    }
}

/// A text that is easier to search, which still knows where each part came from.
struct View {
    text: String,
    /// The place in the original of every byte, and of the end.
    at: Vec<usize>,
}

impl View {
    /// Line ends become `\n`, and with `plain` also typographic characters what a keyboard types.
    fn new(source: &str, plain: bool) -> Self {
        let mut view = Self { text: String::with_capacity(source.len()), at: Vec::with_capacity(source.len() + 1) };
        let mut rest = source.char_indices().peekable();
        while let Some((at, c)) = rest.next() {
            let c = match c {
                '\r' if rest.next_if(|(_, next)| *next == '\n').is_some() => '\n',
                c if plain => typed(c),
                c => c,
            };
            view.text.push(c);
            view.at.resize(view.text.len(), at);
        }
        view.at.push(source.len());
        view
    }

    fn original(&self, place: &Place) -> Place {
        self.at[place.start]..self.at[place.end]
    }
}

fn exact(text: &str, search: &str) -> Vec<Place> {
    text.match_indices(search).map(|(start, found)| start..start + found.len()).collect()
}

/// Where `search` is in the file: letter by letter, or else with other quotes and dashes, or else with other spaces at
/// the ends of lines.
fn find(source: &str, search: &str) -> Vec<Place> {
    for plain in [false, true] {
        let (view, search) = (View::new(source, plain), View::new(search, plain).text);
        let found = exact(&view.text, &search);
        if !found.is_empty() {
            return found.iter().map(|place| view.original(place)).collect();
        }
    }
    let (view, search) = (View::new(source, true), View::new(search, true).text);
    let closed = search.ends_with('\n');
    let wanted: Vec<_> = search.strip_suffix('\n').unwrap_or(&search).split('\n').map(str::trim_end).collect();
    let mut start = 0;
    let lines: Vec<_> = view
        .text
        .split_inclusive('\n')
        .map(|line| {
            start += line.len();
            (start - line.len(), line)
        })
        .collect();
    let mut found: Vec<Place> = vec![];
    for lines in lines.windows(wanted.len()) {
        let same = lines.iter().zip(&wanted).all(|((_, line), wanted)| line.trim_end() == *wanted);
        let ((first, _), (last, line)) = (lines[0], lines[lines.len() - 1]);
        if !same || (closed && !line.ends_with('\n')) || found.last().is_some_and(|before| before.end > first) {
            continue;
        }
        let length = if closed { line.len() } else { line.strip_suffix('\n').unwrap_or(line).len() };
        found.push(first..last + length);
    }
    found.iter().map(|place| view.original(place)).collect()
}

/// The new text with the line ends of the part it replaces, or else those of the file.
fn with_endings(new: &str, region: &str, source: &str) -> String {
    let new = new.replace("\r\n", "\n");
    let usual = |text: &str| {
        let windows = text.matches("\r\n").count();
        match windows.cmp(&(text.matches('\n').count() - windows)) {
            Ordering::Greater => Some("\r\n"),
            Ordering::Less => Some("\n"),
            Ordering::Equal => None,
        }
    };
    let usual = usual(region).or_else(|| usual(source)).unwrap_or("\n");
    let windows = region.matches("\r\n").count();
    if windows == 0 || windows == region.matches('\n').count() {
        return if usual == "\n" { new } else { new.replace('\n', usual) };
    }
    // Both kinds are mixed, so each line keeps the end it had.
    let old: Vec<_> = region.split('\n').collect();
    let lines: Vec<_> = new.split('\n').collect();
    let key = |line: &&str| line.trim_end().chars().map(typed).collect::<String>();
    let (before, after): (Vec<_>, Vec<_>) = (old.iter().map(key).collect(), lines.iter().map(key).collect());
    let mut from: Vec<Option<usize>> = vec![None; lines.len()];
    for op in similar::capture_diff_slices(similar::Algorithm::Myers, &before, &after) {
        op.new_range().zip(op.old_range()).for_each(|(new, old)| from[new] = Some(old));
    }
    let end = |index: usize| match from[index].filter(|index| index + 1 < old.len()) {
        Some(index) if old[index].ends_with('\r') => "\r\n",
        Some(_) => "\n",
        None => usual,
    };
    let last = lines.len() - 1;
    lines.iter().enumerate().flat_map(|(index, line)| [*line, if index < last { end(index) } else { "" }]).collect()
}

/// Helps the model to find what it was looking for.
fn hint(source: &str, old: &str, new: &str) -> Option<String> {
    let view = View::new(source, true).text;
    let new = View::new(new, true).text;
    if new.trim().len() >= 20 && view.contains(&new) {
        return Some("newString is already in the file, so this edit may already be applied.".to_owned());
    }
    let key = |line: &str| line.chars().map(typed).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    let says_something = |line: &&String| line.chars().any(char::is_alphanumeric);
    let original = View::new(source, false).text;
    let lines: Vec<_> = original.split('\n').collect();
    let keys: Vec<_> = lines.iter().map(|line| key(line)).collect();
    let old = View::new(old, false).text;
    let search: Vec<_> = old.split('\n').map(key).collect();
    // Every line found votes for where the whole text would start.
    let mut votes: indexmap::IndexMap<isize, usize> = indexmap::IndexMap::new();
    for (offset, line) in search.iter().enumerate().filter(|(_, line)| says_something(line)) {
        for (index, _) in keys.iter().enumerate().filter(|(_, key)| *key == line) {
            *votes.entry(index as isize - offset as isize).or_default() += 1;
        }
    }
    let wanted = search.iter().filter(says_something).count();
    let (start, count) = votes.into_iter().reduce(|best, vote| if vote.1 > best.1 { vote } else { best })?;
    if count * 2 < wanted {
        return None;
    }
    let matched = |(offset, line): (usize, &String)| {
        let index = usize::try_from(start + offset as isize).ok()?;
        (!line.is_empty() && keys.get(index) == Some(line)).then_some(index)
    };
    let matched: Vec<_> = search.iter().enumerate().filter_map(matched).collect();
    let (first, last) = (*matched.first()?, *matched.last()?);
    let shown = (first..=last).take(HINT_LINES).map(|index| {
        let line = lines[index];
        match line.char_indices().nth(HINT_WIDTH) {
            Some((end, _)) => format!("{}: {}…", index + 1, &line[..end]),
            None => format!("{}: {line}", index + 1),
        }
    });
    Some(format!("The closest lines in the file:\n{}", shown.collect::<Vec<_>>().join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found<'a>(source: &'a str, search: &str) -> Vec<&'a str> {
        find(source, search).into_iter().map(|place| &source[place]).collect()
    }

    #[test]
    fn finds_what_looks_the_same() {
        assert_eq!(found("a b a", "a"), ["a", "a"]);
        assert_eq!(found("say “hi” — ok", "\"hi\" - ok"), ["“hi” — ok"]);
        assert_eq!(found("one  \ntwo\t\nthree", "one\ntwo"), ["one  \ntwo\t"]);
        assert_eq!(found("one\r\ntwo\r\n", "one\ntwo\n"), ["one\r\ntwo\r\n"]);
        assert_eq!(found("one\ntwo", "none"), Vec::<&str>::new());
    }

    #[test]
    fn line_ends_stay() {
        assert_eq!(with_endings("a\nb", "x\r\ny", ""), "a\r\nb");
        assert_eq!(with_endings("a\nb", "x", "1\r\n2\r\n"), "a\r\nb");
        assert_eq!(with_endings("a\nb", "x\ny", "1\r\n2\r\n"), "a\nb");
        assert_eq!(with_endings("1\nnew\n3\n", "1\r\n2\n3\r\n", ""), "1\r\nnew\n3\r\n");
    }

    #[test]
    fn hints() {
        let source = "fn main() {\n    let x = 1;\n    let y = 2;\n}\n";
        let hint = hint(source, "  let x = 1;\n  let y = 3;", "").unwrap();
        assert_eq!(hint, "The closest lines in the file:\n2:     let x = 1;");
    }
}
