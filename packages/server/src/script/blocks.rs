//! Longer texts in front of a script, so that the model does not have to escape them:
//!
//! ```text
//! // @input: readme <<'END'
//! Any `text` at all.
//! END
//! ```

use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;

static OPENER: LazyLock<Regex> = LazyLock::new(|| {
    let name = r"([A-Za-z_$][\w$]*)";
    Regex::new(&format!(r#"^\s*//\s*@input:\s*{name}\s*<<\s*(?:{name}|'{name}'|"{name}")\s*$"#)).unwrap()
});

#[derive(Debug, Default)]
pub struct Blocks {
    /// The script without the texts. Empty lines stand in for them, so that the lines keep their numbers.
    pub code: String,
    pub texts: IndexMap<String, String>,
    /// A line of the script that would also have ended a text, and the line where that text was opened.
    suspect: Option<(usize, usize)>,
}

fn problem(line: usize, message: String) -> String {
    format!("SyntaxError: {message}\n    at <program>:{line}:1")
}

fn plain(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

impl Blocks {
    pub fn read(source: &str) -> Result<Self, String> {
        let lines: Vec<_> = source.split('\n').collect();
        let mut blocks = Self::default();
        let mut openers: Vec<(&str, usize)> = vec![];
        let mut program = vec![];
        let mut started = false;
        let mut index = 0;
        while index < lines.len() {
            let line = lines[index];
            let opener = OPENER.captures(plain(line)).map(|found| {
                let tag = [2, 3, 4].into_iter().find_map(|group| found.get(group)).map_or("", |tag| tag.as_str());
                let end = (index + 1..lines.len()).find(|at| plain(lines[*at]) == tag);
                (found.get(1).map_or("", |name| name.as_str()), tag, end)
            });
            // Once the script has begun, an opener without an end is just a comment.
            let Some((name, tag, end)) = opener.filter(|(.., end)| end.is_some() || !started) else {
                started |= !line.trim().is_empty();
                program.push(line);
                index += 1;
                continue;
            };
            if blocks.texts.contains_key(name) {
                return Err(problem(index + 1, format!("duplicate input block name \"{name}\"")));
            }
            let Some(end) = end else {
                return Err(problem(index + 1, format!("input block \"{name}\" has no closing {tag} line")));
            };
            blocks.texts.insert(name.to_owned(), plain(&lines[index + 1..end].join("\n")).to_owned());
            openers.push((tag, index));
            program.extend(std::iter::repeat_n("", end - index + 1));
            index = end + 1;
        }
        blocks.suspect = program.iter().enumerate().find_map(|(at, line)| {
            let opener = openers.iter().rev().find(|(tag, start)| *tag == plain(line) && *start < at)?;
            Some((at + 1, opener.1 + 1))
        });
        blocks.code = program.join("\n");
        Ok(blocks)
    }

    /// Adds to what is wrong with the script that a text may have ended too early.
    pub fn explain(&self, message: String) -> String {
        let Some((line, opener)) = self.suspect else { return message };
        let (text, place) = message.split_at(message.find("\n    at ").unwrap_or(message.len()));
        let dot = if text.ends_with('.') { "" } else { "." };
        format!(
            "{text}{dot} Line {line} equals the tag of the input block opened at line {opener}; if the block ended early \
             before line {line}, pick a tag the text doesn't contain.{place}"
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_texts_out() {
        let blocks = Blocks::read("// @input: a <<'END'\r\none\r\n\r\nEND\r\nreturn inputs.a").unwrap();
        assert_eq!(blocks.texts["a"], "one\r\n");
        assert_eq!(blocks.code, "\n\n\n\nreturn inputs.a");
        assert!(Blocks::read("// @input: a <<'END\"\nEND").unwrap().texts.is_empty());
    }

    #[test]
    fn a_text_that_ended_early() {
        let blocks = Blocks::read("// @input: a <<X\none\nX\ntwo\nX").unwrap();
        let message = blocks.explain("SyntaxError: no\n    at <program>:4:1".to_owned());
        assert!(message.starts_with("SyntaxError: no. Line 5 equals the tag of the input block opened at line 1;"));
        assert!(message.ends_with("contain.\n    at <program>:4:1"));
    }
}
