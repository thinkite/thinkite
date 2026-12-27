//! The patch language: which files it touches, and what a changed file looks like.

use unicode_normalization::UnicodeNormalization;

use super::super::write::typed;

const ADD: &str = "*** Add File: ";
const DELETE: &str = "*** Delete File: ";
const UPDATE: &str = "*** Update File: ";
const MOVE: &str = "*** Move to:";
const END: &str = "*** End Patch";
const END_OF_FILE: &str = "*** End of File";

#[derive(Debug, PartialEq)]
pub enum Hunk {
    Add { path: String, contents: String },
    Delete { path: String },
    Update { path: String, to: Option<String>, chunks: Vec<Chunk> },
}

/// Lines that change, with the unchanged ones around them.
#[derive(Debug, Default, PartialEq)]
pub struct Chunk {
    old: Vec<String>,
    new: Vec<String>,
    /// A line that stands somewhere before them.
    context: Option<String>,
    at_end: bool,
}

impl Chunk {
    fn is_empty(&self) -> bool {
        self.old.is_empty() && self.new.is_empty()
    }
}

struct Lines<'a> {
    lines: Vec<&'a str>,
    /// Where the last line is, which ends the patch.
    end: usize,
}

pub fn parse(text: &str) -> Result<Vec<Hunk>, String> {
    let text = without_heredoc(text.trim());
    let lines: Vec<_> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    if lines[0].trim() != "*** Begin Patch" {
        return Err("The first line of the patch must be '*** Begin Patch'".to_owned());
    }
    let end = lines.len() - 1;
    if end == 0 || lines[end].trim() != END {
        return Err(format!("The last line of the patch must be '{END}'"));
    }
    let lines = Lines { lines, end };
    let mut hunks = vec![];
    let mut index = 1;
    while index < end {
        let header = lines.lines[index].trim();
        let environment = header.strip_prefix("*** Environment ID:").is_some_and(|id| !id.trim().is_empty());
        if index == 1 && environment {
            index += 1;
            continue;
        }
        let hunk;
        (hunk, index) = if let Some(path) = header.strip_prefix(ADD) {
            lines.add(path.trim(), index + 1)?
        } else if let Some(path) = header.strip_prefix(DELETE) {
            lines.delete(path.trim(), index + 1)?
        } else if let Some(path) = header.strip_prefix(UPDATE) {
            lines.update(path.trim(), index)?
        } else {
            return Err(no_header(header, index));
        };
        hunks.push(hunk);
    }
    Ok(hunks)
}

fn no_header(line: &str, index: usize) -> String {
    format!(
        "Invalid hunk at line {}: '{line}' is not a valid hunk header. Valid hunk headers: '{ADD}{{path}}', \
         '{DELETE}{{path}}', '{UPDATE}{{path}}'",
        index + 1
    )
}

fn invalid(index: usize, reason: impl std::fmt::Display) -> String {
    format!("Invalid hunk at line {}: {reason}", index + 1)
}

fn unexpected(line: &str) -> String {
    format!(
        "Unexpected line found in update hunk: '{line}'. Every line should start with ' ' (context line), '+' (added \
         line), or '-' (removed line)"
    )
}

fn is_boundary(line: &str) -> bool {
    line == END || [ADD, DELETE, UPDATE].iter().any(|header| line.starts_with(header))
}

/// The text of `cat <<EOF`, which some models put around a patch.
fn without_heredoc(text: &str) -> &str {
    let inside = || {
        let rest = match text.strip_prefix("cat") {
            Some(rest) if rest.starts_with(char::is_whitespace) => rest.trim_start(),
            _ => text,
        };
        let rest = rest.strip_prefix("<<")?;
        let quote = if rest.starts_with(['\'', '"']) { &rest[..1] } else { "" };
        let rest = &rest[quote.len()..];
        let word = &rest[..rest.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(rest.len())];
        let rest = rest.strip_prefix(word)?.strip_prefix(quote)?;
        let space = &rest[..rest.len() - rest.trim_start().len()];
        let body = &rest[space.rfind('\n')? + 1..];
        (!word.is_empty()).then_some(body)?.trim_end().strip_suffix(word)?.strip_suffix('\n')
    };
    inside().unwrap_or(text)
}

impl Lines<'_> {
    fn add(&self, path: &str, start: usize) -> Result<(Hunk, usize), String> {
        let mut contents = String::new();
        let mut index = start;
        while index < self.end && !is_boundary(self.lines[index].trim()) {
            let Some(line) = self.lines[index].strip_prefix('+') else {
                let line = self.lines[index].trim();
                let reason =
                    format!("Invalid Add File line for '{path}': expected a line starting with '+', got '{line}'");
                return Err(invalid(index, reason));
            };
            contents.extend([line, "\n"]);
            index += 1;
        }
        Ok((Hunk::Add { path: path.to_owned(), contents }, index))
    }

    fn delete(&self, path: &str, index: usize) -> Result<(Hunk, usize), String> {
        let next = self.lines[index].trim();
        if index < self.end && !is_boundary(next) {
            if next.starts_with("*** ") {
                return Err(no_header(next, index));
            }
            let reason =
                format!("Unexpected line after Delete File '{path}': '{next}'. Delete hunks do not contain body lines");
            return Err(invalid(index, reason));
        }
        Ok((Hunk::Delete { path: path.to_owned() }, index))
    }

    fn update(&self, path: &str, header: usize) -> Result<(Hunk, usize), String> {
        let mut index = header + 1;
        while self.lines.get(index).is_some_and(|line| line.trim_end() == END_OF_FILE) {
            index += 1;
        }
        let mut to = None;
        let line = self.lines.get(index).map_or("", |line| line.trim_end());
        if let Some(place) = line.strip_prefix(MOVE).filter(|place| place.is_empty() || place.starts_with(' ')) {
            if place.trim().is_empty() {
                return Err(invalid(index, format!("Move destination for '{path}' must not be empty")));
            }
            to = Some(place.trim().to_owned());
            index += 1;
        }
        let (chunks, index) = self.chunks(path, header, index)?;
        Ok((Hunk::Update { path: path.to_owned(), to, chunks }, index))
    }

    fn chunks(&self, path: &str, header: usize, mut index: usize) -> Result<(Vec<Chunk>, usize), String> {
        let mut chunks: Vec<Chunk> = vec![];
        let mut ended = false;
        while index < self.end {
            let line = self.lines[index];
            let bare = line.trim_end();
            let context = if bare == "@@" { Some("") } else { bare.strip_prefix("@@ ") };
            if ended {
                if bare.is_empty() {
                    index += 1;
                    continue;
                }
                if context.is_none() && is_boundary(bare) {
                    break;
                }
                if context.is_none() {
                    return Err(invalid(index, no_marker(line)));
                }
                ended = false;
            }
            if bare == END_OF_FILE {
                if let Some(chunk) = chunks.last_mut() {
                    if chunk.is_empty() {
                        return Err(invalid(index, "Update hunk does not contain any lines"));
                    }
                    (chunk.at_end, ended) = (true, true);
                }
                index += 1;
                continue;
            }
            if is_boundary(bare) {
                break;
            }
            if let Some(context) = context {
                if chunks.last().is_some_and(Chunk::is_empty) {
                    return Err(invalid(index, unexpected(line)));
                }
                let context = (bare != "@@").then(|| context.to_owned());
                chunks.push(Chunk { context, ..Chunk::default() });
                index += 1;
                continue;
            }
            if chunks.is_empty() {
                chunks.push(Chunk::default());
            }
            let Some(chunk) = chunks.last_mut() else { break };
            let text = || line[1..].to_owned();
            match line.chars().next() {
                None => {
                    chunk.old.push(String::new());
                    chunk.new.push(String::new());
                }
                Some(' ') => {
                    chunk.old.push(text());
                    chunk.new.push(text());
                }
                Some('-') => chunk.old.push(text()),
                Some('+') => chunk.new.push(text()),
                Some(_) if chunk.is_empty() => return Err(invalid(index, unexpected(line))),
                Some(_) => return Err(invalid(index, no_marker(line))),
            }
            index += 1;
        }
        match chunks.last() {
            None => Err(invalid(header, format!("Update file hunk for path '{path}' is empty"))),
            Some(last) if last.is_empty() => match self.lines[index].trim() {
                END => Err(invalid(index, "Update hunk does not contain any lines")),
                line => Err(invalid(index, unexpected(line))),
            },
            Some(_) => Ok((chunks, index)),
        }
    }
}

fn no_marker(line: &str) -> String {
    format!("Expected update hunk to start with a @@ context marker, got: '{line}'")
}

/// The file at `path` with the changes. `text` is what is in it now.
pub fn change(path: &str, chunks: &[Chunk], text: &str) -> Result<String, String> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    lines.pop_if(|line| line.is_empty());
    // Which lines give way to which.
    let mut changes = vec![];
    let mut from = 0;
    for chunk in chunks {
        if let Some(context) = chunk.context.as_ref().filter(|context| !context.is_empty()) {
            let found = seek(&lines, std::slice::from_ref(context), from, false);
            from = found.ok_or_else(|| format!("Failed to find context '{context}' in {path}"))? + 1;
        }
        if chunk.old.is_empty() {
            changes.push((lines.len(), 0, &chunk.new[..]));
            continue;
        }
        let (mut old, mut new) = (&chunk.old[..], &chunk.new[..]);
        let mut found = seek(&lines, old, from, chunk.at_end);
        if found.is_none()
            && let Some((last, before)) = old.split_last()
            && last.is_empty()
        {
            old = before;
            new = new.split_last().filter(|(last, _)| last.is_empty()).map_or(new, |(_, before)| before);
            found = seek(&lines, old, from, chunk.at_end);
        }
        let Some(found) = found else {
            let blank = chunk.old.iter().all(String::is_empty);
            return Err(match chunk.old.len() {
                1 if blank => format!("Failed to find an expected blank line in {path}"),
                count if blank => format!("Failed to find {count} consecutive blank lines in {path}"),
                _ => format!("Failed to find expected lines in {path}:\n{}", chunk.old.join("\n")),
            });
        };
        changes.push((found, old.len(), new));
        from = found + old.len();
    }
    changes.sort_by_key(|(start, ..)| *start);
    for (start, count, new) in changes.into_iter().rev() {
        lines.splice(start..start + count, new.iter().map(String::as_str));
    }
    // The file ends with one line break, and keeps empty lines before it.
    lines.push("");
    Ok(lines.join("\n"))
}

/// Finds lines: letter by letter, or else with other spaces around them, or else with other quotes and dashes.
fn seek(lines: &[&str], wanted: &[String], from: usize, at_end: bool) -> Option<usize> {
    let last = lines.len().checked_sub(wanted.len()).filter(|last| *last >= from && !wanted.is_empty())?;
    let first = if at_end { last } else { from };
    fn plain(line: &str) -> String {
        line.trim().nfc().map(typed).collect()
    }
    let same: [fn(&str, &str) -> bool; 4] =
        [|a, b| a == b, |a, b| a.trim_end() == b.trim_end(), |a, b| a.trim() == b.trim(), |a, b| plain(a) == plain(b)];
    same.iter().find_map(|same| {
        (first..=last).find(|start| lines[*start..].iter().zip(wanted).all(|(line, wanted)| same(line, wanted)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patched(patch: &str, text: &str) -> Result<String, String> {
        let hunks = parse(&format!("*** Begin Patch\n*** Update File: a\n{patch}\n*** End Patch"))?;
        let Hunk::Update { path, chunks, .. } = &hunks[0] else { panic!("{hunks:?}") };
        change(path, chunks, text)
    }

    #[test]
    fn finds_and_changes_lines() {
        assert_eq!(patched("@@ b\n-c\n+d", "c\nb\nc\n").unwrap(), "c\nb\nd\n");
        assert_eq!(patched("-  say “hi”\n+x", "say \"hi\"  ").unwrap(), "x\n");
        assert_eq!(patched("+end", "a\n\n").unwrap(), "a\n\nend\n");
        assert_eq!(patched("-a\n+b\n*** End of File", "a\na\n").unwrap(), "a\nb\n");
        assert_eq!(patched("-x\n+b", "a").unwrap_err(), "Failed to find expected lines in a:\nx");
    }

    #[test]
    fn heredocs() {
        let hunks = parse("cat <<'EOF'\n*** Begin Patch\n*** Delete File: a b\n*** End Patch\nEOF").unwrap();
        assert_eq!(hunks, [Hunk::Delete { path: "a b".to_owned() }]);
        assert!(parse("*** Begin Patch\n*** End Patch").unwrap().is_empty());
        assert_eq!(parse("x").unwrap_err(), "The first line of the patch must be '*** Begin Patch'");
    }
}
