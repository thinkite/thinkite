//! Files that come with a message.

use std::fs;
use std::path::Path;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use futures_util::future::try_join_all;
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_with::skip_serializing_none;
use url::Url;

use crate::error::{Error, Result};
use crate::{media, sort};

const FOLDER: &str = "application/x-directory";
const UNKNOWN: &str = "application/octet-stream";

/// A file the way a client names it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename = "PromptInput.FileAttachment")]
pub struct Named {
    uri: String,
    source: Option<Source>,
    name: Option<String>,
    description: Option<String>,
    mention: Option<Mention>,
}

/// The place in the text that mentions something.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename = "Prompt.Mention")]
pub struct Mention {
    start: i64,
    end: i64,
    text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Source {
    Inline,
    Uri { uri: String },
}

/// A file as it is kept with the message, whatever happens to the original.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Attachment {
    /// In base64.
    pub data: String,
    pub mime: String,
    source: Source,
    pub name: Option<String>,
    description: Option<String>,
    mention: Option<Mention>,
}

/// What was found at the address of a file.
struct Found {
    bytes: Vec<u8>,
    source: Source,
    name: Option<String>,
    /// Known already, so nobody has to guess.
    mime: Option<&'static str>,
    /// What the client says it is.
    declared: Option<String>,
    /// The lines that are meant, if not all of them.
    lines: Option<(usize, Option<usize>)>,
}

fn refuse(message: impl Into<String>) -> Error {
    Error::Field { message: message.into(), field: "files" }
}

/// Reads all files. If one cannot be read, the message as a whole is refused.
pub async fn read_all(files: Vec<Named>) -> Result<Vec<Attachment>> {
    try_join_all(files.into_iter().map(read)).await
}

async fn read(file: Named) -> Result<Attachment> {
    let inline = file.uri.starts_with("data:");
    // The bytes themselves do not belong in an error.
    let label =
        file.name.clone().unwrap_or_else(|| if inline { "inline attachment".to_owned() } else { file.uri.clone() });
    let found = match inline {
        true => decode(&file.uri, &label, file.source.clone())?,
        false => {
            let uri = file.uri.clone();
            tokio::task::spawn_blocking(move || open(&uri)).await.map_err(anyhow::Error::from)??
        }
    };
    if found.bytes.len() as u64 > media::MAX_BYTES {
        return Err(too_large(&label));
    }
    let detected = found.mime.unwrap_or_else(|| media::detect(&found.bytes));
    let name = found.name.as_ref().or(file.name.as_ref());
    let mime = match detected {
        UNKNOWN => {
            let guess = name.and_then(|name| mime_guess::from_path(name).first_raw()).map(str::to_owned);
            [found.declared, guess].into_iter().flatten().find(|mime| is_believable(mime))
        }
        _ => None,
    };
    let mut data = match found.lines.filter(|_| detected == "text/plain") {
        Some((start, end)) => {
            let text = String::from_utf8_lossy(&found.bytes);
            let count = end.map_or(usize::MAX, |end| (end + 1).saturating_sub(start));
            let lines: Vec<_> = text.split('\n').skip(start - 1).take(count).collect();
            BASE64_STANDARD.encode(lines.join("\n"))
        }
        None => BASE64_STANDARD.encode(&found.bytes),
    };
    let mut mime = mime.unwrap_or_else(|| detected.to_owned());
    if media::is_resizable(detected) {
        let (smaller, kind) = media::shrink_encoded(label, data, detected).await.map_err(refuse)?;
        (data, mime) = (smaller, kind.to_owned());
    }
    Ok(Attachment {
        data,
        mime,
        source: found.source,
        name: file.name.or(found.name),
        description: file.description,
        mention: file.mention,
    })
}

fn too_large(label: &str) -> Error {
    refuse(format!("Attachment exceeds the {} byte limit: {label}", media::MAX_BYTES))
}

/// Pictures, PDFs and text are recognised by their content. If that failed, a name does not make them one.
fn is_believable(mime: &str) -> bool {
    let is_text = mime.is_empty()
        || mime.starts_with("text/")
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
        || ["application/json", "application/xml", "application/javascript", "application/x-javascript"]
            .contains(&mime);
    !is_text && mime != UNKNOWN && mime != "application/pdf" && !mime.starts_with("image/")
}

/// Reads a `data:` address.
fn decode(uri: &str, label: &str, source: Option<Source>) -> Result<Found> {
    let broken = || refuse(format!("Invalid attachment data URL: {label}"));
    let (head, data) = uri["data:".len()..].split_once(',').ok_or_else(broken)?;
    let bytes = match head.split(';').any(|part| part.eq_ignore_ascii_case("base64")) {
        true => BASE64_STANDARD.decode(data).map_err(|_| broken())?,
        false => percent_decode_str(data).decode_utf8().map_err(|_| broken())?.into_owned().into_bytes(),
    };
    let declared = head.split(';').next().map(|mime| mime.trim().to_lowercase());
    Ok(Found { bytes, source: source.unwrap_or(Source::Inline), name: None, mime: None, declared, lines: None })
}

/// Reads a file or lists a folder on this computer.
fn open(uri: &str) -> Result<Found> {
    let unreadable = |_: std::io::Error| refuse(format!("Unable to read attachment: {uri}"));
    let url = Url::parse(uri).map_err(|_| refuse(format!("Invalid attachment URI: {uri}")))?;
    if url.scheme() != "file" {
        return Err(refuse(format!("Unsupported attachment URI: {uri}")));
    }
    let number = |name: &str| {
        let value = url.query_pairs().find(|(key, _)| key == name)?.1.parse().ok();
        value.filter(|number: &usize| *number > 0)
    };
    let path = url.to_file_path().map_err(|()| refuse(format!("Invalid file URI: {uri}")))?;
    let info = fs::metadata(&path).map_err(unreadable)?;
    let found = Found {
        bytes: vec![],
        source: Source::Uri { uri: uri.to_owned() },
        name: path.file_name().map(|name| name.to_string_lossy().into_owned()),
        mime: None,
        declared: None,
        lines: number("start").map(|start| (start, number("end"))),
    };
    if info.is_dir() {
        let bytes = list(&path).map_err(unreadable)?.into_bytes();
        return Ok(Found { bytes, mime: Some(FOLDER), lines: None, ..found });
    }
    if !info.is_file() {
        return Err(refuse(format!("Attachment is not a file: {uri}")));
    }
    if info.len() > media::MAX_BYTES {
        return Err(too_large(uri));
    }
    Ok(Found { bytes: fs::read(&path).map_err(unreadable)?, ..found })
}

/// The names in a folder, one for each line: first the folders, then the files.
fn list(folder: &Path) -> std::io::Result<String> {
    let mut names = vec![];
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() || kind.is_file() {
            names.push((kind.is_file(), entry.file_name().to_string_lossy().into_owned()));
        }
    }
    names.sort_by(|(a, first), (b, second)| a.cmp(b).then_with(|| sort::by_name(first, second)));
    let names: Vec<_> = names.into_iter().map(|(file, name)| if file { name } else { name + "/" }).collect();
    Ok(names.join("\n"))
}

/// What the model gets of a file.
#[derive(Debug, PartialEq)]
pub enum Piece {
    Text(String),
    /// The file itself, for the model to look at.
    Media {
        data: String,
        mime: String,
        name: Option<String>,
    },
}

impl Attachment {
    pub fn is_media(&self) -> bool {
        let shown = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"];
        shown.contains(&self.mime.as_str()) || self.mime.starts_with("audio/") || self.mime.starts_with("video/")
    }

    fn is_inline_media(&self) -> bool {
        self.is_media() && self.source == Source::Inline
    }

    /// Whether the model can read it without a tool.
    pub fn is_readable(&self) -> bool {
        self.is_media() || self.mime == "text/plain" || self.mime == FOLDER
    }

    /// The name, or else the address.
    pub fn label(&self) -> &str {
        match (&self.name, &self.source) {
            (Some(name), _) => name,
            (None, Source::Uri { uri }) => uri,
            (None, Source::Inline) => "inline attachment",
        }
    }

    fn path(&self) -> Option<String> {
        let Source::Uri { uri } = &self.source else { return None };
        let path = Url::parse(uri).ok().filter(|url| url.scheme() == "file")?.to_file_path().ok()?;
        Some(path.to_string_lossy().into_owned())
    }

    fn text(&self) -> String {
        let bytes = BASE64_STANDARD.decode(&self.data).unwrap_or_default();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn pieces(&self, name_all: bool) -> Vec<Piece> {
        let about = self.description.iter().map(|text| format!("Description: {text}\n")).collect::<String>();
        if self.mime == "text/plain" {
            return vec![Piece::Text(format!("\n\nAttached file: {}\n{about}\n{}", self.label(), self.text()))];
        }
        if self.mime == FOLDER {
            let path = self.path().unwrap_or_else(|| self.label().to_owned());
            let text = format!("\n\nAttached directory: {path}\n{about}\n{}", self.text());
            return vec![Piece::Text(if self.data.is_empty() { text.trim_end().to_owned() } else { text })];
        }
        if !self.is_media() {
            return vec![];
        }
        let title = match self.path() {
            Some(path) => Some(format!("Attached file: {path}")),
            None => self.title(name_all),
        };
        let (data, mime, name) = (self.data.clone(), self.mime.clone(), self.name.clone());
        title.map(Piece::Text).into_iter().chain([Piece::Media { data, mime, name }]).collect()
    }

    /// Tells the model which of several files the text means.
    fn title(&self, name_all: bool) -> Option<String> {
        let mention = self.mention.as_ref().map(|mention| mention.text.as_str()).filter(|text| !text.is_empty());
        let name = self.name.as_deref().filter(|name| !name.is_empty());
        if let Some(short) = mention.and_then(|mention| mention.strip_prefix('@')).filter(|short| !short.is_empty()) {
            let last = name.and_then(|name| name.rsplit('/').next());
            return Some(match name {
                Some(name) if name != short && last != Some(short) => format!("Attached file (@{short}): {name}"),
                _ => format!("Attached file: {}", name.unwrap_or(short)),
            });
        }
        match (mention, name) {
            _ if !name_all => None,
            (Some(mention), Some(name)) => Some(format!("Attached file ({mention}): {name}")),
            (one, other) => one.or(other).map(|name| format!("Attached file: {name}")),
        }
    }
}

/// All files of a message for the model. One that is mentioned twice is only shown once.
pub fn pieces(files: &[Attachment]) -> Vec<Piece> {
    let mentioned = |file: &&Attachment| file.is_inline_media() && file.mention.is_some();
    let with_at = |file: &Attachment| file.mention.as_ref().is_some_and(|mention| mention.text.starts_with('@'));
    let name_all = files.iter().any(|file| mentioned(&file) && with_at(file));
    let same = |a: &Attachment, b: &Attachment| {
        let text = |file: &Attachment| file.mention.as_ref().map(|mention| mention.text.clone());
        (&a.mime, &a.name, &a.description, &a.data) == (&b.mime, &b.name, &b.description, &b.data) && text(a) == text(b)
    };
    let new = |(index, file): &(usize, &Attachment)| {
        !mentioned(file) || !files[..*index].iter().any(|earlier| mentioned(&earlier) && same(earlier, file))
    };
    files.iter().enumerate().filter(new).flat_map(|(_, file)| file.pieces(name_all)).collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    async fn attach(file: serde_json::Value) -> Result<Attachment, String> {
        read(serde_json::from_value(file).unwrap()).await.map_err(|error| error.to_string())
    }

    #[tokio::test]
    async fn addresses() {
        let folder = std::env::temp_dir().join(crate::id::ascending("thinkite-attach"));
        fs::create_dir_all(folder.join("sub")).unwrap();
        fs::write(folder.join("a b.txt"), "one\ntwo\nthree\nfour").unwrap();
        let uri = |rest: &str| format!("{}{rest}", Url::from_file_path(folder.join("a b.txt")).unwrap());

        let part = attach(json!({"uri": uri("?start=2&end=3")})).await.unwrap();
        assert_eq!((part.text().as_str(), part.mime.as_str(), part.label()), ("two\nthree", "text/plain", "a b.txt"));
        assert_eq!(attach(json!({"uri": uri("?start=3")})).await.unwrap().text(), "three\nfour");
        let list = attach(json!({"uri": Url::from_file_path(&folder).unwrap().as_str()})).await.unwrap();
        assert_eq!((list.text().as_str(), list.mime.as_str()), ("sub/\na b.txt", FOLDER));
        fs::remove_dir_all(folder).unwrap();

        let refused = |message: &str| Err(message.to_owned());
        assert_eq!(attach(json!({"uri": "x"})).await, refused("Invalid attachment URI: x"));
        assert_eq!(attach(json!({"uri": "ftp://a/b"})).await, refused("Unsupported attachment URI: ftp://a/b"));
        assert_eq!(
            attach(json!({"uri": "data:;base64,YQ"})).await,
            refused("Invalid attachment data URL: inline attachment")
        );
        let text = attach(json!({"uri": "data:text/x,a%20b", "name": "n"})).await.unwrap();
        assert_eq!((text.text().as_str(), text.mime.as_str()), ("a b", "text/plain"));
        let zip = attach(json!({"uri": "data:application/zip;base64,UEsDBAAA"})).await.unwrap();
        assert_eq!((zip.mime.as_str(), zip.is_readable()), ("application/zip", false));
    }

    #[test]
    fn pictures_are_named_only_when_mentioned() {
        let picture = |name: &str, mention: Option<&str>| Attachment {
            data: name.to_owned(),
            mime: "image/png".to_owned(),
            source: Source::Inline,
            name: Some(name.to_owned()),
            description: None,
            mention: mention.map(|text| Mention { start: 0, end: 1, text: text.to_owned() }),
        };
        let titles = |files: &[Attachment]| -> Vec<String> {
            let title = |piece| if let Piece::Text(text) = piece { Some(text) } else { None };
            pieces(files).into_iter().filter_map(title).collect()
        };
        assert!(titles(&[picture("a.png", None), picture("b.png", Some("[Image 1]"))]).is_empty());
        let files = [picture("a.png", None), picture("x/b.png", Some("@b.png")), picture("x/b.png", Some("@b.png"))];
        assert_eq!(titles(&files), ["Attached file: a.png", "Attached file: x/b.png"]);
        assert_eq!(pieces(&files).len(), 4);
    }
}
