//! Keeps the books on a script: which tools it called and which files it changed.

use std::sync::Mutex;

use serde::Serialize;
use serde_json::{Map, Value};
use serde_with::skip_serializing_none;
use tokio::sync::Notify;

use crate::session::message::{Content, Native};
use crate::tool::output::size;

/// The longest text shown of the input of a call, and what is left of it once there was a lot to show.
const LONG: usize = 16_000;
const SHORT: usize = 200;
const BUDGET: usize = 1_000_000;
const MAX_FILES: usize = 50;
const MAX_PATCHES: usize = 200_000;
/// How the line begins that stands for a picture in a result.
const MARK: &str = "[Picture ";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Completed,
    Error,
    Interrupted,
}

/// A call that a script made.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Row {
    pub tool: String,
    pub status: Status,
    pub input: Option<Value>,
    pub metadata: Option<Value>,
}

pub struct Picture {
    pub content: Content,
    /// The file in base64.
    data: std::ops::Range<usize>,
}

impl Picture {
    fn new(content: Content) -> Option<Self> {
        let Content::File { uri, mime, .. } = &content else { return None };
        let start = format!("data:{mime};base64,");
        let data = uri.starts_with(&start).then_some(start.len()..uri.len())?;
        Some(Self { content, data })
    }

    pub fn mime(&self) -> &str {
        match &self.content {
            Content::File { mime, .. } => mime,
            Content::Text { .. } => "",
        }
    }

    fn uri(&self) -> &str {
        match &self.content {
            Content::File { uri, .. } => uri,
            Content::Text { .. } => "",
        }
    }

    pub fn data(&self) -> &str {
        &self.uri()[self.data.clone()]
    }

    pub fn about(&self) -> String {
        format!("{}, {}", self.mime(), size(self.data.len() as u64 * 3 / 4))
    }
}

#[derive(Default)]
struct Pages {
    rows: Vec<Row>,
    /// How much of the budget is used.
    shown: usize,
    files: Vec<Value>,
    patches: usize,
    /// Pictures and the like that the calls returned. The script knows them by their place here, counted from 1.
    pictures: Vec<Picture>,
    /// Those that the script wants the model to see.
    wanted: Vec<usize>,
}

#[derive(Default)]
pub struct Book {
    pages: Mutex<Pages>,
    pub changed: Notify,
}

/// How JavaScript measures a text.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The first `limit` characters, if there are more.
pub fn head(text: &str, limit: usize) -> Option<&str> {
    let mut seen = 0;
    let (end, _) = text.char_indices().find(|(_, c)| {
        seen += c.len_utf16();
        seen > limit
    })?;
    Some(&text[..end])
}

/// An input as an object, unless there is nothing to show.
fn shown(input: &Value) -> Option<Value> {
    match input {
        Value::Null => None,
        Value::Object(fields) => (!fields.is_empty()).then(|| input.clone()),
        other => Some(Map::from_iter([("input".to_owned(), other.clone())]).into()),
    }
}

impl Pages {
    fn cap(&mut self, value: &mut Value) {
        match value {
            Value::String(text) => {
                let limit = if self.shown < BUDGET { LONG } else { SHORT };
                let size = length(text);
                self.shown += size.min(limit);
                if let Some(start) = head(text, limit) {
                    *text = format!("{start}… [{} more chars]", size - limit);
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| self.cap(item)),
            Value::Object(fields) => fields.values_mut().for_each(|field| self.cap(field)),
            _ => {}
        }
    }
}

impl Book {
    /// Opens a row. Returns its number.
    pub fn begin(&self, tool: &str, input: &Value) -> usize {
        let mut pages = self.pages.lock().unwrap();
        let mut input = shown(input);
        if let Some(input) = &mut input {
            pages.cap(input);
        }
        pages.rows.push(Row { tool: tool.to_owned(), status: Status::Running, input, metadata: None });
        self.changed.notify_one();
        pages.rows.len() - 1
    }

    pub fn end(&self, row: usize, status: Status) {
        self.pages.lock().unwrap().rows[row].status = status;
        self.changed.notify_one();
    }

    /// Adds what the tool says about the call. Clients read it together with the whole input.
    pub fn describe(&self, row: usize, input: &Value, metadata: &Native) {
        let metadata: Native = metadata
            .iter()
            .filter(|(key, _)| *key != "files")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if metadata.is_empty() {
            return;
        }
        let (input, metadata) = (shown(input), Value::from(metadata));
        let size = length(&metadata.to_string()) + input.as_ref().map_or(2, |input| length(&input.to_string()));
        let mut pages = self.pages.lock().unwrap();
        if pages.shown + size > BUDGET {
            return;
        }
        pages.shown += size;
        let row = &mut pages.rows[row];
        row.input = input.or(row.input.take());
        row.metadata = Some(metadata);
    }

    /// Takes down the change of a file. Of very many or very long ones only the counts are kept, or nothing.
    pub fn change(&self, mut file: Value) {
        let mut pages = self.pages.lock().unwrap();
        if pages.files.len() >= MAX_FILES {
            return;
        }
        let size = file["patch"].as_str().map_or(0, str::len);
        if pages.patches + size > MAX_PATCHES {
            file.as_object_mut().map(|file| file.shift_remove("patch"));
        } else {
            pages.patches += size;
        }
        pages.files.push(file);
        self.changed.notify_one();
    }

    /// Puts the pictures of a call aside. Returns what the script is told about each.
    pub fn keep(&self, content: Vec<Content>) -> Vec<String> {
        let mut pages = self.pages.lock().unwrap();
        let add = |picture: Picture| {
            pages.pictures.push(picture);
            let (number, picture) = (pages.pictures.len(), &pages.pictures[pages.pictures.len() - 1]);
            format!("{MARK}{number}: {}; image({number}) shows it to you]", picture.about())
        };
        content.into_iter().filter_map(Picture::new).map(add).collect()
    }

    /// Shows the model the pictures that `what` stands for: a number, a result that mentions some, or a file.
    pub fn want(&self, what: &Value) -> Result<(), String> {
        let mut pages = self.pages.lock().unwrap();
        let count = pages.pictures.len();
        let found: Vec<usize> = match what {
            Value::Number(number) => {
                number.as_u64().and_then(|number| usize::try_from(number).ok()).into_iter().collect()
            }
            Value::String(text) => {
                let numbers = text.split(MARK).skip(1).filter_map(|rest| rest.split(':').next()?.parse().ok());
                numbers.collect()
            }
            Value::Object(fields) => {
                let uri = fields.get("uri").and_then(Value::as_str);
                let place = uri.and_then(|uri| pages.pictures.iter().position(|picture| picture.uri() == uri));
                place.map(|place| place + 1).into_iter().collect()
            }
            _ => vec![],
        };
        if found.is_empty() || found.iter().any(|number| !(1..=count).contains(number)) {
            let there = match count {
                0 => "No call of this script has returned a picture so far.".to_owned(),
                1 => "This script has 1 picture so far.".to_owned(),
                _ => format!("This script has {count} pictures so far."),
            };
            return Err(format!(
                "image expects the number of a picture, or a result with a line such as `{MARK}1: …]`. {there}"
            ));
        }
        for number in found {
            if !pages.wanted.contains(&(number - 1)) {
                pages.wanted.push(number - 1);
            }
        }
        Ok(())
    }

    /// Nothing goes on after the end of the script.
    pub fn close(&self) {
        let mut pages = self.pages.lock().unwrap();
        pages
            .rows
            .iter_mut()
            .filter(|row| row.status == Status::Running)
            .for_each(|row| row.status = Status::Interrupted);
    }

    pub fn rows(&self) -> Vec<Row> {
        self.pages.lock().unwrap().rows.clone()
    }

    /// What clients see of the script.
    pub fn metadata(&self) -> Native {
        let pages = self.pages.lock().unwrap();
        let rows = serde_json::to_value(&pages.rows).unwrap_or_default();
        let mut metadata = Native::from_iter([("toolCalls".to_owned(), rows)]);
        if !pages.files.is_empty() {
            metadata.insert("files".to_owned(), pages.files.clone().into());
        }
        metadata
    }

    /// The pictures that the model shall see, in the order in which the script named them, and the others by their number.
    pub fn pictures(&self) -> (Vec<Content>, Vec<(usize, Picture)>) {
        let mut pages = self.pages.lock().unwrap();
        let mut all: Vec<_> = std::mem::take(&mut pages.pictures).into_iter().map(Some).collect();
        let shown = pages.wanted.iter().filter_map(|&place| Some(all[place].take()?.content)).collect();
        let others = all.into_iter().enumerate().filter_map(|(place, picture)| Some((place + 1, picture?)));
        (shown, others.collect())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn long_inputs_are_cut() {
        let book = Book::default();
        book.begin("a", &json!({"text": "é".repeat(LONG + 5)}));
        book.begin("b", &json!([1]));
        book.begin("c", &json!({}));
        let rows = book.rows();
        assert!(rows[0].input.as_ref().unwrap()["text"].as_str().unwrap().ends_with("é… [5 more chars]"));
        assert_eq!(rows[1].input, Some(json!({"input": [1]})));
        assert_eq!(rows[2].input, None);
    }

    #[test]
    fn only_wanted_pictures_are_shown() {
        let book = Book::default();
        let picture = |data: &str| Content::File {
            uri: format!("data:image/png;base64,{data}"),
            mime: "image/png".into(),
            name: None,
        };
        assert!(book.want(&json!(1)).unwrap_err().ends_with("No call of this script has returned a picture so far."));
        assert_eq!(book.keep(vec![Content::text("done")]), Vec::<String>::new());
        let first = book.keep(vec![Content::text("done"), picture("AAAA")]);
        assert_eq!(first, ["[Picture 1: image/png, 3 bytes; image(1) shows it to you]"]);
        let more = book.keep(vec![picture("BBBB"), picture("CCCC"), picture("DDDD")]);
        for what in
            [json!(format!("done\n{}", more.join("\n"))), json!(2), json!({"uri": "data:image/png;base64,AAAA"})]
        {
            book.want(&what).unwrap();
        }
        for what in
            [json!(0), json!(5), json!(1.5), json!(-1), json!("done"), json!(null), json!({"uri": "x"}), json!([1])]
        {
            assert!(book.want(&what).unwrap_err().ends_with("This script has 4 pictures so far."), "{what}");
        }
        book.keep(vec![picture("EEEE")]);
        let (shown, others) = book.pictures();
        assert_eq!(shown, ["BBBB", "CCCC", "DDDD", "AAAA"].map(picture));
        assert_eq!(others.iter().map(|(number, picture)| (*number, picture.data())).collect::<Vec<_>>(), [(5, "EEEE")]);
    }

    #[test]
    fn many_changes_keep_their_counts() {
        let book = Book::default();
        let file = |size| json!({"file": "a", "additions": 1, "patch": "x".repeat(size)});
        [150_000, 60_000, 40_000].into_iter().for_each(|size| book.change(file(size)));
        let files = &book.metadata()["files"];
        assert!(files[0]["patch"].is_string() && files[1]["patch"].is_null() && files[2]["patch"].is_string());
        assert_eq!(files[1], json!({"file": "a", "additions": 1}));
    }
}
