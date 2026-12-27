//! Keeps long output short for the model: the start, a note about what is missing, and the end.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::Output;
use crate::config::Entry;
use crate::id;
use crate::session::message::Content;

pub const MAX_LINES: usize = 2_000;
pub const MAX_BYTES: usize = 50 * 1024;
/// How long the full output stays on disk.
pub const KEEP: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// How much of an output the model gets.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Room {
    pub lines: usize,
    pub bytes: usize,
}

impl Default for Room {
    fn default() -> Self {
        Self { lines: MAX_LINES, bytes: MAX_BYTES }
    }
}

impl Room {
    pub fn of(entries: &[Entry]) -> Self {
        let wanted = entries.iter().rev().find_map(|entry| match entry {
            Entry::Document { info, .. } => info.tool_output.as_ref(),
            Entry::Directory { .. } => None,
        });
        let read = |name: &str| {
            let number = wanted?.get(name)?.as_u64().filter(|number| *number > 0)?;
            usize::try_from(number).ok()
        };
        let usual = Self::default();
        Self { lines: read("max_lines").unwrap_or(usual.lines), bytes: read("max_bytes").unwrap_or(usual.bytes) }
    }
}

/// The two ends of an output that are shown.
pub struct Ends<'a> {
    pub start: &'a [u8],
    pub end: &'a [u8],
    /// The end begins in the middle of a line.
    cuts_line: bool,
    cut: u64,
}

fn newlines(bytes: &[u8]) -> usize {
    bytes.iter().filter(|byte| **byte == b'\n').count()
}

fn find(bytes: &[u8], from: usize) -> Option<usize> {
    bytes.get(from..)?.iter().position(|byte| *byte == b'\n').map(|at| from + at)
}

fn rfind(bytes: &[u8]) -> Option<usize> {
    bytes.iter().rposition(|byte| *byte == b'\n')
}

/// The first and last byte of the character that a cut at `cut` would tear apart.
fn torn(bytes: &[u8], cut: usize) -> Option<(usize, usize)> {
    let start = (cut.saturating_sub(3)..cut).rev().find(|at| bytes[*at] & 0xc0 != 0x80)?;
    let length = match bytes[start] {
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => return None,
    };
    let character = bytes.get(start..start + length)?;
    (start + length > cut && std::str::from_utf8(character).is_ok()).then_some((start, start + length))
}

/// Splits an output of `size` bytes. `head` holds its beginning and `tail` everything from byte `tail_from` on; for an
/// output in memory both are the whole of it.
pub fn ends<'a>(head: &'a [u8], tail: &'a [u8], tail_from: usize, size: usize, room: Room) -> Ends<'a> {
    let Room { lines, bytes: max } = room;
    let head_size = size.min(max.div_ceil(2));
    let tail_start = size.saturating_sub(max / 2);
    let start = &head[..start_end(head, head_size, lines.div_ceil(2), head_size == size, tail_start)];
    let from = end_start(tail, tail_start.saturating_sub(tail_from), lines / 2);
    let end = &tail[from..];
    let cuts_line = !end.is_empty() && tail_from + from > 0 && (from == 0 || tail[from - 1] != b'\n');
    Ends { start, end, cuts_line, cut: size.saturating_sub(start.len() + end.len()) as u64 }
}

fn start_end(bytes: &[u8], limit: usize, lines: usize, whole: bool, tail_start: usize) -> usize {
    let bound = limit.min(bytes.len());
    let mut end = 0;
    for _ in 0..lines {
        match find(bytes, end) {
            Some(next) if next < bound => end = next + 1,
            _ => return snap_start(bytes, bound, whole, tail_start),
        }
    }
    end
}

/// Rather ends at a line break than in the middle of a line, unless that would drop more than half.
fn snap_start(bytes: &[u8], bound: usize, whole: bool, tail_start: usize) -> usize {
    if whole || bound == 0 {
        return bound;
    }
    if bytes.get(bound) == Some(&b'\n') && bound + 1 < tail_start {
        return bound + 1;
    }
    let line_end = rfind(&bytes[..bound]).map_or(0, |at| at + 1);
    if line_end > bound / 2 {
        return line_end;
    }
    if bytes[bound - 1] == b'\r' && bytes.get(bound) == Some(&b'\n') {
        return bound - 1;
    }
    torn(bytes, bound).map_or(bound, |(start, _)| start)
}

fn end_start(bytes: &[u8], from: usize, lines: usize) -> usize {
    let min = from.min(bytes.len());
    if lines == 0 || min == bytes.len() {
        return bytes.len();
    }
    // Where the line begins that is looked at; a line break at the very end closes the last line.
    let mut start = bytes.len() - usize::from(bytes.last() == Some(&b'\n'));
    for _ in 0..lines {
        match rfind(&bytes[..start]) {
            Some(previous) if previous + 1 >= min => start = previous,
            _ => return snap_end(bytes, min),
        }
    }
    start + 1
}

fn snap_end(bytes: &[u8], min: usize) -> usize {
    if min == 0 || bytes[min - 1] == b'\n' {
        return min;
    }
    match find(bytes, min) {
        Some(at) if at + 1 < bytes.len() && at + 1 - min < (bytes.len() - min) / 2 => at + 1,
        _ => torn(bytes, min).map_or(min, |(_, end)| end),
    }
}

pub fn size(bytes: u64) -> String {
    match bytes {
        1 => "1 byte".to_owned(),
        0..1024 => format!("{bytes} bytes"),
        1024..=1_048_576 => format!("{} KB", (bytes as f64 / 1024.0).round()),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

impl Ends<'_> {
    /// The shortened text of an output with `total` lines. `saved` says where to find all of it.
    pub fn show(&self, total: Option<usize>, saved: &str) -> String {
        let note = self.note(total, saved);
        let text = |bytes| String::from_utf8_lossy(bytes).into_owned();
        let parts = [text(self.start), note, text(self.end)];
        let trimmed = |part: &String| {
            let part = part.strip_suffix('\n').map_or(part.as_str(), |part| part.strip_suffix('\r').unwrap_or(part));
            part.to_owned()
        };
        parts.iter().filter(|part| !part.is_empty()).map(trimmed).collect::<Vec<_>>().join("\n\n")
    }

    fn note(&self, total: Option<usize>, saved: &str) -> String {
        let size = size(self.cut);
        let Some(total) = total else { return format!("[{size} cut; {saved}]") };
        let open = |bytes: &[u8]| !bytes.is_empty() && bytes.last() != Some(&b'\n');
        let first = newlines(self.start) + 1;
        let shown = newlines(self.end) + usize::from(open(self.end));
        let last = total - shown + usize::from(self.cuts_line);
        let part = if open(self.start) || self.cuts_line { "part of " } else { "" };
        let range = if first == last { format!("line {first}") } else { format!("lines {first}-{last}") };
        format!("[{part}{range} of {total} cut ({size}); {saved}]")
    }
}

pub fn count_lines(text: &[u8]) -> usize {
    newlines(text) + usize::from(!text.is_empty() && text.last() != Some(&b'\n'))
}

/// Saves results that are too long and leaves only their two ends to the model.
#[derive(Debug, Clone)]
pub struct Limits {
    pub folder: PathBuf,
}

impl Limits {
    /// Tools that already say whether they left something out are taken at their word.
    pub async fn apply(&self, mut output: Output, room: Room) -> Output {
        if output.metadata.contains_key("truncated") {
            return output;
        }
        if output.whole {
            return output.with("truncated", false);
        }
        let texts = output.content.iter().filter_map(|part| match part {
            Content::Text { text } => Some(text.as_str()),
            Content::File { .. } => None,
        });
        let mut all = String::new();
        for text in texts {
            if !all.is_empty() && !all.ends_with('\n') {
                all.push('\n');
            }
            all.push_str(text);
        }
        let (bytes, total) = (all.as_bytes(), count_lines(all.as_bytes()));
        if total <= room.lines && bytes.len() <= room.bytes {
            output.metadata.insert("truncated".to_owned(), false.into());
            return output;
        }
        let file = self.folder.join(id::ascending("tool"));
        let saved = match self.save(&file, bytes).await {
            Ok(()) => {
                output.metadata.insert("outputPath".to_owned(), file.to_string_lossy().into());
                format!("full output saved to {}", file.display())
            }
            Err(error) => format!("full output could not be saved: {error}"),
        };
        output.metadata.insert("truncated".to_owned(), true.into());
        let shown = ends(bytes, bytes, 0, bytes.len(), room).show(Some(total), &saved);
        let first = output.content.iter().position(|part| matches!(part, Content::Text { .. }));
        output.content.retain(|part| matches!(part, Content::File { .. }));
        output.content.insert(first.unwrap_or_default(), Content::text(shown));
        output
    }

    /// Saves something the model cannot be shown.
    pub async fn keep(&self, bytes: &[u8], ending: Option<&str>) -> std::io::Result<PathBuf> {
        let ending = ending.map(|ending| format!(".{ending}")).unwrap_or_default();
        let file = self.folder.join(format!("{}{ending}", id::ascending("tool")));
        self.save(&file, bytes).await?;
        Ok(file)
    }

    async fn save(&self, file: &Path, bytes: &[u8]) -> std::io::Result<()> {
        tokio::fs::create_dir_all(&self.folder).await?;
        tokio::fs::write(file, bytes).await
    }
}

/// Deletes files in `folder` that nobody has written to for a week.
pub fn sweep(folder: &Path) {
    let Ok(files) = std::fs::read_dir(folder) else { return };
    for file in files.flatten() {
        let old = file
            .metadata()
            .and_then(|info| info.modified())
            .is_ok_and(|changed| SystemTime::now().duration_since(changed).is_ok_and(|age| age > KEEP));
        if old && file.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cut(text: &str, max: usize, lines: usize) -> String {
        let bytes = text.as_bytes();
        ends(bytes, bytes, 0, bytes.len(), Room { bytes: max, lines }).show(Some(count_lines(bytes)), "saved")
    }

    #[test]
    fn whole_lines_are_kept() {
        let text: String = (1..=10).map(|line| format!("line {line}\n")).collect();
        assert_eq!(cut(&text, 1000, 4), "line 1\nline 2\n\n[lines 3-8 of 10 cut (42 bytes); saved]\n\nline 9\nline 10");
        assert_eq!(cut(&text, 30, 100), "line 1\nline 2\n\n[lines 3-8 of 10 cut (42 bytes); saved]\n\nline 9\nline 10");
    }

    #[test]
    fn characters_stay_whole() {
        assert_eq!(cut(&"é".repeat(10), 10, 100), "éé\n\n[part of line 1 of 1 cut (12 bytes); saved]\n\néé");
    }

    #[test]
    fn sizes() {
        assert_eq!([size(1), size(900), size(2048), size(3 << 20)], ["1 byte", "900 bytes", "2 KB", "3.0 MB"]);
    }
}
