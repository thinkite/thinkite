//! Markdown files that start with a few settings between two lines of `---`.

use std::borrow::Cow;

use serde::de::DeserializeOwned;

/// The settings and the text below them. Nothing if the settings cannot be read or do not fit.
pub fn parse<T: DeserializeOwned>(file: &str) -> Option<(T, &str)> {
    let (settings, text) = split(file);
    let settings = if settings.trim().is_empty() { "{}" } else { settings };
    let read = |settings: &str| serde_saphyr::from_str(settings).ok();
    Some((read(settings).or_else(|| read(&quote(settings)))?, text))
}

fn split(file: &str) -> (&str, &str) {
    let file = file.trim_start_matches('\u{feff}');
    let Some(rest) = file.strip_prefix("---").and_then(|rest| rest.trim_start_matches('\r').strip_prefix('\n')) else {
        return ("", file);
    };
    let mut at = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return (&rest[..at], &rest[at + line.len()..]);
        }
        at += line.len();
    }
    (rest, "")
}

/// Other agents accept `description: Use this: now` and `argument-hint: [a] b`, which is not YAML. Such values are put
/// in quotes.
fn quote(settings: &str) -> String {
    let line = |line: &str| -> String {
        let quoted = line.split_once(':').and_then(|(key, value)| {
            let plain = !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            let value = value.trim();
            let whole = |open, close| value.starts_with(open) && value.ends_with(close);
            let fine =
                value.is_empty() || value.starts_with(['"', '\'', '|', '>']) || whole('[', ']') || whole('{', '}');
            (plain && !fine).then(|| format!("{key}: '{}'", value.replace('\'', "''")))
        });
        // A number or `true` has to stay one.
        let simple = serde_saphyr::from_str::<serde_json::Value>(line).is_ok();
        quoted.filter(|_| !simple).map_or(Cow::Borrowed(line), Cow::Owned).into_owned()
    };
    settings.lines().map(line).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    #[test]
    fn settings_and_text() {
        let read = |file| parse::<Value>(file).unwrap();
        assert_eq!(read("---\na: 1\n---\nText\n"), (json!({"a": 1}), "Text\n"));
        assert_eq!(read("---\r\na: b\r\n---\r\nText"), (json!({"a": "b"}), "Text"));
        assert_eq!(read("Only text\n---\n"), (json!({}), "Only text\n---\n"));
        assert_eq!(read("---\n---\nText"), (json!({}), "Text"));
        let loose = "---\nhint: [Tag] it's\nabout: Use this: now\ndone: true\n---\n";
        assert_eq!(read(loose).0, json!({"hint": "[Tag] it's", "about": "Use this: now", "done": true}));
        assert_eq!(parse::<Value>("---\n\tx: [\n---\n"), None);
    }
}
