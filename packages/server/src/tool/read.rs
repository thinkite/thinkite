//! Reads a file or lists a folder.

use std::cmp::Ordering;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read as _};
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use serde::de::Error;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use super::files::{Kind, Target, outside};
use super::output::{MAX_BYTES, MAX_LINES};
use super::{Call, Failure, Output, Tool, given};
use crate::permission::Wish;
use crate::session::Change;
use crate::session::message::{Content, Problem};

const MAX_MEDIA: u64 = 20 * 1024 * 1024;
/// How many lines are shown when the model asks for more than there are.
const TAIL: usize = 100;
/// How much of a line is shown that is too long as a whole.
const EXCERPT: usize = 2_000;
const INSTRUCTIONS: [&str; 2] = ["AGENTS.md", "CLAUDE.md"];

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    path: String,
    offset: Option<i64>,
    #[serde(default, deserialize_with = "positive")]
    limit: Option<usize>,
}

fn positive<'de, D: Deserializer<'de>>(input: D) -> Result<Option<usize>, D::Error> {
    match Option::deserialize(input)? {
        Some(0) => Err(D::Error::custom("Expected a value greater than 0")),
        limit => Ok(limit),
    }
}

pub struct Read;

/// Why a path cannot be read.
enum Trouble {
    Missing,
    Told(String),
}

impl From<std::io::Error> for Trouble {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => Self::Missing,
            _ => Self::Told(String::new()),
        }
    }
}

#[async_trait]
impl Tool for Read {
    fn name(&self) -> &'static str {
        "read"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { mut path, offset, limit } = call.arguments(self.name(), input)?;
        let mut target = Target::new(call.turn, &path, call.turn.here(), Kind::Any);
        approve(call, &target).await?;
        let mut result = open(&target, &path, offset, limit).await;
        if matches!(result, Err(Trouble::Missing))
            && let Some(name) = look_alike(&target.path)
        {
            path = Path::new(&path).with_file_name(&name).to_string_lossy().into_owned();
            target = Target::new(call.turn, &path, call.turn.here(), Kind::File);
            // It is in the same folder, so only the file itself is new.
            approve_file(call, &target).await?;
            result = open(&target, &path, offset, limit).await;
        }
        if let Ok(Opened { oversized: Some(line), .. }) = &result
            && call.in_script
        {
            // A script could not tell an excerpt from the real thing.
            return Err(Failure::new(line.clone()));
        }
        let output = result.map(|opened| opened.output).map_err(|trouble| match trouble {
            Trouble::Missing => Failure::new(missing(&path, &target.path)),
            Trouble::Told(text) if text.is_empty() => Failure::new(format!("Unable to read {path}")),
            Trouble::Told(text) => Problem::new("unknown", text).into(),
        })?;
        instructions(call, &target).await?;
        Ok(output)
    }
}

async fn approve(call: &Call<'_>, target: &Target) -> Result<(), Failure> {
    if let Some(wish) = outside(std::slice::from_ref(target)) {
        call.ask(wish).await?;
    }
    approve_file(call, target).await
}

async fn approve_file(call: &Call<'_>, target: &Target) -> Result<(), Failure> {
    let (resources, save) = (vec![target.name.clone()], vec!["*".to_owned()]);
    call.ask(Wish { action: "read", resources, save, metadata: None }).await
}

struct Opened {
    output: Output,
    /// What a script is told of a line that is too long to be read.
    oversized: Option<String>,
}

impl From<Output> for Opened {
    fn from(output: Output) -> Self {
        Self { output, oversized: None }
    }
}

async fn open(target: &Target, path: &str, offset: Option<i64>, limit: Option<usize>) -> Result<Opened, Trouble> {
    let (target, path) = (target.clone(), path.to_owned());
    let most = limit.unwrap_or(MAX_LINES).min(MAX_LINES);
    let read = move || {
        let info = target.path.metadata()?;
        if info.is_dir() {
            return folder(&target, &path, offset, most).map(Opened::from);
        }
        if !info.is_file() {
            return Err(Trouble::Told(format!("Path is not a file or directory: {}", target.name)));
        }
        let mut start = vec![];
        File::open(&target.path)?.take(64).read_to_end(&mut start)?;
        if let Some((kind, mime)) = media(&start) {
            if info.len() > MAX_MEDIA {
                return Err(Trouble::Told(format!("Media exceeds {MAX_MEDIA} byte ingestion limit: {}", target.name)));
            }
            let data = BASE64_STANDARD.encode(std::fs::read(&target.path)?);
            let uri = format!("data:{mime};base64,{data}");
            let place = url::Url::from_file_path(&target.path).map(String::from).unwrap_or_default();
            let value = json!({"type": "media", "mime": mime, "name": path, "uri": place});
            let text = format!("{kind} read successfully: {path} [{mime}]");
            let mut output = Output { value: Some(value), ..Output::text(text) }.with("truncated", false);
            output.content.push(Content::File { uri, mime: mime.to_owned(), name: Some(path) });
            return Ok(output.into());
        }
        let paged = info.len() > MAX_BYTES as u64 || offset.is_some() || limit.is_some();
        file(&target, &path, offset, most, paged)
    };
    tokio::task::spawn_blocking(read).await.unwrap_or_else(|_| Err(Trouble::Told(String::new())))
}

/// Files that a model can look at or listen to, told by how they start.
fn media(start: &[u8]) -> Option<(&'static str, &'static str)> {
    let at = |offset: usize, magic: &[u8]| start.get(offset..).is_some_and(|rest| rest.starts_with(magic));
    Some(match () {
        () if at(0, b"\x89PNG\r\n\x1a\n") => ("Image", "image/png"),
        () if at(0, b"\xff\xd8\xff") => ("Image", "image/jpeg"),
        () if at(0, b"GIF87a") || at(0, b"GIF89a") => ("Image", "image/gif"),
        () if at(0, b"RIFF") && at(8, b"WEBP") => ("Image", "image/webp"),
        () if at(0, b"%PDF-") => ("PDF", "application/pdf"),
        () if at(0, b"RIFF") && at(8, b"WAVE") => ("Audio", "audio/wav"),
        () if at(0, b"ID3") || at(0, b"\xff\xfb") => ("Audio", "audio/mpeg"),
        () if at(4, b"ftypM4A") => ("Audio", "audio/mp4"),
        () if at(4, b"ftyp") => ("Video", "video/mp4"),
        () => return None,
    })
}

fn folder(target: &Target, path: &str, offset: Option<i64>, limit: usize) -> Result<Output, Trouble> {
    if offset.is_some_and(|offset| offset < 0) {
        let text = format!("A negative offset only works for files, and {} is a directory", target.name);
        return Err(Trouble::Told(text));
    }
    let mut entries = vec![];
    for entry in std::fs::read_dir(&target.path)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        match entry.path().metadata() {
            Ok(info) if info.is_dir() => entries.push((false, format!("{name}/"))),
            _ => entries.push((true, name)),
        }
    }
    entries.sort_by(|(a, first), (b, second)| a.cmp(b).then_with(|| by_name(first, second)));
    let start = offset.unwrap_or(0).max(1) as usize;
    let shown: Vec<_> = entries.iter().skip(start - 1).take(limit).map(|(_, name)| name.as_str()).collect();
    let mut lines = match shown.len() {
        0 => vec![format!("Read directory {path}, 0 entries")],
        count => vec![format!("Read directory {path}, entries {start}-{}", start + count - 1)],
    };
    lines.extend(shown.iter().map(|name| (*name).to_owned()));
    let next = start + shown.len();
    let more = next <= entries.len();
    if more {
        lines.push(continued(next));
    }
    let value = given(json!({"type": "directory", "next": more.then_some(next), "entries": shown}));
    Ok(Output { value: Some(value), ..Output::text(lines.join("\n")) }.with("truncated", more))
}

/// Without regard to upper and lower case, as people sort names.
fn by_name(a: &str, b: &str) -> Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

fn continued(next: usize) -> String {
    format!("[Output truncated. Continue reading with offset: {next}]")
}

/// A line without its end. Of a very long one only the start is kept.
struct Line {
    start: Vec<u8>,
    size: usize,
    /// Whether there is a line break behind it.
    ended: bool,
}

impl Line {
    fn next(input: &mut impl BufRead) -> std::io::Result<Option<Self>> {
        let mut line = Self { start: vec![], size: 0, ended: false };
        let mut any = false;
        loop {
            let bytes = input.fill_buf()?;
            if bytes.is_empty() {
                return Ok(any.then_some(line));
            }
            any = true;
            let end = bytes.iter().position(|byte| *byte == b'\n');
            let piece = &bytes[..end.unwrap_or(bytes.len())];
            line.size += piece.len();
            let room = (MAX_BYTES + 1).saturating_sub(line.start.len());
            line.start.extend(&piece[..piece.len().min(room)]);
            let used = piece.len() + usize::from(end.is_some());
            input.consume(used);
            if end.is_some() {
                line.ended = true;
                return Ok(Some(line));
            }
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.start).into_owned()
    }
}

fn count(path: &Path) -> std::io::Result<usize> {
    let mut input = BufReader::new(File::open(path)?);
    let mut count = 0;
    while Line::next(&mut input)?.is_some() {
        count += 1;
    }
    Ok(count)
}

fn file(target: &Target, path: &str, offset: Option<i64>, limit: usize, paged: bool) -> Result<Opened, Trouble> {
    let wanted = offset.filter(|offset| *offset != 0).unwrap_or(1);
    let total = if wanted == 1 { None } else { Some(count(&target.path)?) };
    let (first, past_end) = match (wanted, total) {
        (1, _) | (_, None) => (1, false),
        (back, Some(total)) if back < 0 => (total.saturating_add_signed(back as isize) + 1, false),
        (line, Some(total)) if line as usize > total => ((total + 1).saturating_sub(limit.min(TAIL)).max(1), true),
        (line, _) => (line as usize, false),
    };
    let mut input = BufReader::new(File::open(&target.path)?);
    let mut lines: VecDeque<String> = VecDeque::new();
    let (mut number, mut start, mut size) = (0, first, 0);
    let mut next = None;
    let mut oversized = None;
    let mut ended = false;
    let binary = || Trouble::Told(format!("Cannot read binary file: {}", target.name));
    while let Some(line) = Line::next(&mut input)? {
        number += 1;
        ended = line.ended;
        if line.start.contains(&0) {
            return Err(binary());
        }
        if number < first {
            continue;
        }
        if !past_end && lines.len() >= limit {
            next = Some(number);
            break;
        }
        if line.size > MAX_BYTES {
            if lines.is_empty() || past_end {
                oversized = Some((number, line));
                lines.clear();
                (start, size) = (number + 1, 0);
                if past_end {
                    continue;
                }
                next = Line::next(&mut input)?.map(|_| number + 1);
            } else {
                next = Some(number);
            }
            break;
        }
        let mut text = line.text();
        // The end of a line in a Windows file shows only when the whole file does.
        if paged && text.ends_with('\r') {
            text.pop();
        }
        if number == 1 {
            text = text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text);
        }
        let cost = text.len() + usize::from(!lines.is_empty());
        if !past_end && !lines.is_empty() && size + cost > MAX_BYTES {
            next = Some(number);
            break;
        }
        size += cost;
        lines.push_back(text);
        while past_end && size > MAX_BYTES && lines.len() > 1 {
            size -= lines.pop_front().map_or(0, |line| line.len() + 1);
            start += 1;
        }
    }
    let note = |total: usize| match past_end {
        true => format!(
            " (offset {wanted} is past the end; the file has {total} {})",
            if total == 1 { "line" } else { "lines" }
        ),
        false => String::new(),
    };
    let oversized = oversized.filter(|_| lines.is_empty());
    let skipped = oversized.as_ref().map(|(number, line)| {
        let more = next.map(|next| format!(" Continue reading with offset: {next}.")).unwrap_or_default();
        let (size, most) = (big(line.size), big(MAX_BYTES));
        format!("Line {number} is {size}, more than the {most} one read returns, so it isn't shown.{more}")
    });
    let mut content = lines.iter().map(String::as_str).collect::<Vec<_>>().join("\n");
    if ended && !paged && next.is_none() {
        // The whole file is given as it is.
        content.push('\n');
    }
    let value = given(json!({"type": "text", "offset": start, "next": next, "content": content}));
    let truncated = next.is_some() || oversized.is_some();
    let mut shown = match oversized {
        Some((number, line)) => vec![
            format!("Read file {path}, line {number}{}", note(number)),
            format!("{number}: [line {number} is {}; only its first 2,000 characters are shown below]", big(line.size)),
            line.text().chars().take(EXCERPT).collect(),
        ],
        None if lines.is_empty() => vec![format!("Read file {path}, 0 lines{}", note(0))],
        None => {
            let last = start + lines.len() - 1;
            let mut shown = vec![format!("Read file {path}, lines {start}-{last}{}", note(last))];
            shown.extend(lines.iter().enumerate().map(|(index, line)| format!("{}: {line}", start + index)));
            shown
        }
    };
    shown.extend(next.map(continued));
    let output = Output { value: Some(value), ..Output::text(shown.join("\n")) }.with("truncated", truncated);
    Ok(Opened { output, oversized: skipped })
}

fn big(bytes: usize) -> String {
    match bytes {
        0..0x10_0000 => format!("{} KB", bytes.div_ceil(1024)),
        _ => format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0),
    }
}

/// The same name for the eye: some programs write other spaces and quotes than people type.
fn canonical(name: &str) -> String {
    let plain = |c| match c {
        '\u{a0}' | '\u{202f}' => ' ',
        '\u{2018}' | '\u{2019}' => '\'',
        c => c,
    };
    unicode_normalization::UnicodeNormalization::nfc(name).map(plain).collect()
}

fn names(folder: &Path) -> std::io::Result<Vec<String>> {
    let entries = std::fs::read_dir(folder)?;
    Ok(entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
}

/// The only file that looks the same as the one that is missing.
fn look_alike(path: &Path) -> Option<String> {
    let wanted = canonical(path.file_name()?.to_str()?);
    let mut found = names(path.parent()?).ok()?.into_iter().filter(|name| canonical(name) == wanted);
    found.next().filter(|_| found.next().is_none())
}

fn missing(given: &str, path: &Path) -> String {
    let mut parts = vec![format!("File not found: {given}")];
    let Some(folder) = path.parent() else { return parts.remove(0) };
    let mut suggestions: Vec<PathBuf> = vec![];
    let siblings = names(folder);
    let gone = matches!(&siblings, Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    if let Ok(names) = siblings {
        let found = similar(names, &path.file_name().unwrap_or_default().to_string_lossy());
        suggestions.extend(found.into_iter().map(|name| Path::new(given).with_file_name(name)));
    } else if gone {
        let mut child = folder;
        while let Some(parent) = child.parent() {
            if let Ok(names) = names(parent) {
                parts.push(format!(
                    "The folder {} does not exist. The nearest folder that does is {}.",
                    child.display(),
                    parent.display()
                ));
                let found = similar(names, &child.file_name().unwrap_or_default().to_string_lossy());
                suggestions.extend(found.into_iter().map(|name| parent.join(name)));
                break;
            }
            child = parent;
        }
    }
    if !suggestions.is_empty() {
        let list: Vec<_> = suggestions.iter().map(|path| path.to_string_lossy()).collect();
        parts.push(format!("Did you mean one of these?\n{}", list.join("\n")));
    }
    parts.join("\n\n")
}

/// Up to three names the model may have meant, the likeliest first.
fn similar(names: Vec<String>, wanted: &str) -> Vec<String> {
    let stem = |name: &str| Path::new(name).file_stem().map_or(name.to_owned(), |stem| stem.to_string_lossy().into());
    let name = wanted.to_lowercase();
    let base = stem(&name);
    let typos = match base.chars().count() {
        0..3 => 0,
        3..5 => 1,
        _ => 2,
    };
    let rank = |candidate: &str| {
        let other = stem(candidate);
        let contains = |a: &str, b: &str| a.contains(b) || b.contains(a);
        match () {
            () if candidate == name => Some(1),
            () if other == base => Some(2),
            () if other.len().min(base.len()) >= 3 && (contains(candidate, &name) || contains(&other, &base)) => {
                Some(3)
            }
            () if typos > 0 && strsim::levenshtein(&other, &base) <= typos => Some(4),
            () => None,
        }
    };
    let mut found: Vec<_> = names
        .into_iter()
        .filter(|entry| entry != wanted)
        .filter_map(|entry| {
            let lower = entry.to_lowercase();
            Some((rank(&lower)?, strsim::levenshtein(&lower, &name), entry))
        })
        .collect();
    found.sort();
    found.into_iter().take(3).map(|(.., entry)| entry).collect()
}

/// Instructions in the folders between the project and the file count from now on.
async fn instructions(call: &Call<'_>, target: &Target) -> Result<(), Failure> {
    if target.outside.is_some() {
        return Ok(());
    }
    let path = crate::git::real(&target.path);
    let here = crate::git::real(call.turn.here());
    let start = if path.is_dir() { Some(path.as_path()) } else { path.parent() };
    let folders = start.into_iter().flat_map(Path::ancestors).take_while(|folder| !here.starts_with(folder));
    let claude = call.turn.engine.paths.switches.claude_prompt;
    let names = &INSTRUCTIONS[..1 + usize::from(claude)];
    let found: Vec<(String, String)> = folders
        .filter_map(|folder| {
            let file = names.iter().map(|name| folder.join(name)).find(|file| file.is_file())?;
            let text = std::fs::read_to_string(&file).ok().filter(|_| file != path)?;
            Some((file.to_string_lossy().into_owned(), text))
        })
        .collect();
    if found.is_empty() {
        return Ok(());
    }
    let (log, root) = (call.turn.log.clone(), crate::git::real(&call.turn.project.directory));
    let tell = move |write: &mut crate::db::Write| {
        // Read the list and add to it in one go, so that two reads at once do not tell the same twice.
        let known: Vec<String> = write
            .prepare_cached(
                "SELECT path.value FROM session_message, json_each(data, '$.metadata.instruction.paths') AS path
                 WHERE session_id = ?1 AND type = 'synthetic'",
            )?
            .query_map([&*log.session], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let new: Vec<_> = found.into_iter().filter(|(path, _)| !known.contains(path)).collect();
        if new.is_empty() {
            return Ok(());
        }
        let paths: Vec<_> = new.iter().map(|(path, _)| path.clone()).collect();
        let texts: Vec<_> = new.iter().map(|(path, text)| format!("Instructions from: {path}\n{text}")).collect();
        let short = |path: &String| {
            Path::new(path).strip_prefix(&root).map_or(path.clone(), |path| path.to_string_lossy().into())
        };
        let description = format!("Loaded {}", paths.iter().map(short).collect::<Vec<_>>().join(", "));
        let metadata = Some(json!({"instruction": {"paths": paths}}));
        log.record(write, Change::Synthetic { text: texts.join("\n\n"), description: Some(description), metadata })
    };
    Ok(call.turn.engine.db.write(tell).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(content: &str, offset: Option<i64>, limit: usize) -> String {
        let path = std::env::temp_dir().join(crate::id::ascending("thinkite-test"));
        std::fs::write(&path, content).unwrap();
        let target = Target { name: "f".to_owned(), path: path.clone(), outside: None };
        let read = file(&target, "f", offset, limit, true);
        std::fs::remove_file(path).unwrap();
        match read {
            Ok(opened) => match &opened.output.content[0] {
                Content::Text { text } => text.clone(),
                Content::File { .. } => unreachable!(),
            },
            Err(Trouble::Told(text)) => text,
            Err(Trouble::Missing) => "missing".to_owned(),
        }
    }

    #[test]
    fn pages() {
        assert_eq!(text("a\r\nb\nc", None, 10), "Read file f, lines 1-3\n1: a\n2: b\n3: c");
        assert_eq!(text("", None, 10), "Read file f, 0 lines");
        let next = "[Output truncated. Continue reading with offset: 3]";
        assert_eq!(text("a\nb\nc\n", None, 2), format!("Read file f, lines 1-2\n1: a\n2: b\n{next}"));
        assert_eq!(text("a\nb\nc\n", Some(-2), 10), "Read file f, lines 2-3\n2: b\n3: c");
        let past = "Read file f, lines 2-3 (offset 9 is past the end; the file has 3 lines)\n2: b\n3: c";
        assert_eq!(text("a\nb\nc\n", Some(9), 2), past);
        assert_eq!(text("a\0b", None, 2), "Cannot read binary file: f");
    }

    #[test]
    fn long_lines_are_cut() {
        let shown = text(&format!("{}\nb\n", "x".repeat(60 * 1024)), None, 10);
        let head = "Read file f, line 1\n1: [line 1 is 60 KB; only its first 2,000 characters are shown below]\nxx";
        assert!(shown.starts_with(head) && shown.ends_with("x\n[Output truncated. Continue reading with offset: 2]"));
    }

    #[test]
    fn suggestions() {
        let names = ["main.rs", "main.ts", "maim.rs", "other.rs"].map(str::to_owned).to_vec();
        assert_eq!(similar(names, "Main.rs"), ["main.rs", "main.ts", "maim.rs"]);
    }
}
