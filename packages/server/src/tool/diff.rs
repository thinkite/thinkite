//! Shows the change of a file as a patch.

use std::fmt::Write;

use serde_json::{Value, json};
use similar::{ChangeTag, DiffOp, TextDiff};

/// Unchanged lines around each change.
const CONTEXT: usize = 4;

pub fn of(file: &str, before: &str, after: &str) -> Value {
    let mut patch = format!("Index: {file}\n{}\n--- {file}\n+++ {file}\n", "=".repeat(67));
    let (mut additions, mut deletions) = (0, 0);
    let diff = TextDiff::from_lines(before, after);
    for hunk in diff.grouped_ops(CONTEXT) {
        let (Some(first), Some(last)) = (hunk.first(), hunk.last()) else { continue };
        let range = |of: fn(&DiffOp) -> std::ops::Range<usize>| {
            let (start, end) = (of(first).start, of(last).end);
            // A side without lines is given as line 0.
            if start == end { format!("{start},0") } else { format!("{},{}", start + 1, end - start) }
        };
        let _ = writeln!(patch, "@@ -{} +{} @@", range(DiffOp::old_range), range(DiffOp::new_range));
        for change in hunk.iter().flat_map(|op| diff.iter_changes(op)) {
            let sign = match change.tag() {
                ChangeTag::Equal => ' ',
                ChangeTag::Delete => {
                    deletions += 1;
                    '-'
                }
                ChangeTag::Insert => {
                    additions += 1;
                    '+'
                }
            };
            let _ = writeln!(patch, "{sign}{}", change.value().strip_suffix('\n').unwrap_or(change.value()));
            if change.missing_newline() {
                patch.push_str("\\ No newline at end of file\n");
            }
        }
    }
    json!({"file": file, "patch": patch, "status": "modified", "additions": additions, "deletions": deletions})
}

/// Takes the spaces away that all lines of a patch begin with.
pub fn outdent(patch: &str) -> String {
    let content =
        |line: &str| line.starts_with(['+', '-', ' ']) && !line.starts_with("---") && !line.starts_with("+++");
    let indent = |line: &str| {
        let text = &line[1..];
        let space = text.len() - text.trim_start().len();
        (space < text.len()).then(|| text[..space].chars().count())
    };
    let Some(shared @ 1..) = patch.split('\n').filter(|line| content(line)).filter_map(indent).min() else {
        return patch.to_owned();
    };
    let shorter = |line: &str| match content(line) {
        true => line.chars().take(1).chain(line.chars().skip(1 + shared)).collect(),
        false => line.to_owned(),
    };
    patch.split('\n').map(shorter).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunks() {
        let changed = of("a", "one\ntwo\n", "one\nthree\n");
        let head = format!("Index: a\n{}\n--- a\n+++ a\n", "=".repeat(67));
        assert_eq!(changed["patch"], format!("{head}@@ -1,2 +1,2 @@\n one\n-two\n+three\n"));
        assert_eq!(changed["additions"], 1);
        assert_eq!(of("a", "", "x")["patch"], format!("{head}@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n"));
    }
}
