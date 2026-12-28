//! Shows the files of a folder.

use std::io::{ErrorKind, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use super::input::{Here, Json as Input, Query};
use super::place::at;
use crate::error::{Error, Result};
use crate::folder;
use crate::git::real;
use crate::project::{Location, relative};
use crate::sort::by_name;

pub const READ: &str = "/api/fs/read/";

/// Everything but these is written as `%XX` in the name of a download.
const NAME: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~');

#[derive(Deserialize)]
pub struct Folder {
    path: Option<String>,
}

pub async fn list(State(app): super::State, Here(location): Here, Query(folder): Query<Folder>) -> Result<Json<Value>> {
    app.config.entries(&location.directory).await?;
    let here = PathBuf::from(&location.directory);
    let name = folder.path.unwrap_or_else(|| ".".to_owned());
    let path = PathBuf::from(Location::new(here.join(&name)).directory);
    let read = move || {
        let entries = std::fs::read_dir(&path).map_err(|error| match error.kind() {
            ErrorKind::NotFound | ErrorKind::NotADirectory => Error::FolderNotFound(name),
            _ => error.into(),
        })?;
        let mut found = vec![];
        for entry in entries.flatten() {
            let kind = entry.file_type()?;
            if !kind.is_dir() && !kind.is_file() {
                continue;
            }
            let relative = match relative(&here, &entry.path()) {
                name if name.is_empty() => ".".to_owned(),
                name => name,
            };
            found.push((kind.is_file(), if kind.is_dir() { format!("{relative}/") } else { relative }));
        }
        found.sort_by(|(a, first), (b, second)| a.cmp(b).then_with(|| by_name(first, second)));
        let entry = |(file, path)| json!({"path": path, "type": if file { "file" } else { "directory" }});
        Ok::<_, Error>(found.into_iter().map(entry).collect::<Vec<_>>())
    };
    let entries = tokio::task::spawn_blocking(read).await.map_err(anyhow::Error::from)??;
    Ok(at(&location, entries))
}

#[derive(Deserialize)]
pub struct Place {
    path: String,
}

/// The names of the folders in any folder of this computer, for choosing one.
pub async fn browse(State(app): super::State, Query(wanted): Query<Place>) -> Result<Json<Value>> {
    let home = app.engine.paths.home.clone();
    let path = folder::place(&home, &wanted.path);
    let folders = tokio::task::spawn_blocking(move || folder::list(&path, false, true));
    let folders = folders.await.map_err(anyhow::Error::from)?.map_err(|error| unusable(&error))?;
    let names: Vec<_> = folders.iter().map(|folder| &folder["name"]).collect();
    Ok(Json(json!({"home": home, "folders": names})))
}

/// Says where the chosen folder is, and makes it if it is new.
pub async fn choose(State(app): super::State, Input(wanted): Input<Place>) -> Result<Json<Value>> {
    let path = folder::place(&app.engine.paths.home, &wanted.path);
    tokio::fs::create_dir_all(&path).await.map_err(|error| unusable(&error))?;
    Ok(Json(json!({"path": path})))
}

/// Says to the user what is wrong with a folder.
fn unusable(error: &std::io::Error) -> Error {
    let message = match error.kind() {
        ErrorKind::NotFound => "There is no such folder.".to_owned(),
        ErrorKind::NotADirectory | ErrorKind::AlreadyExists => "This is not a folder.".to_owned(),
        ErrorKind::PermissionDenied => "Thinkite has no permission for this folder.".to_owned(),
        _ => error.to_string(),
    };
    Error::Invalid { message, kind: None, field: None }
}

/// One file, as a whole or in part. What lies outside the folder counts as missing.
pub async fn read(State(app): super::State, Here(location): Here, request: Request) -> Result<Response> {
    app.config.entries(&location.directory).await?;
    let raw = request.uri().path().strip_prefix(READ).unwrap_or_default();
    let Some(name) = decoded(raw) else { return Ok((StatusCode::NOT_FOUND, nothing()).into_response()) };
    let found =
        find(&location, &name).and_then(|path| Some((path.metadata().ok().filter(|info| info.is_file())?, path)));
    let (info, path) = found.ok_or_else(|| Error::FileNotFound(name.clone()))?;
    let changed = info.modified().ok().filter(|time| *time > UNIX_EPOCH);
    let file = Version { size: info.len(), changed };

    let mut headers = file.headers();
    describe(&mut headers, &name, &path);
    if file.is_known(request.headers()) {
        return Ok((StatusCode::NOT_MODIFIED, headers, nothing()).into_response());
    }
    let wanted = request.headers().get(header::RANGE).and_then(|range| range.to_str().ok());
    let wanted = wanted.filter(|_| request.method() == Method::GET && file.is_same(request.headers()));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    let (status, start, length) = match wanted.map_or(Range::Whole, |range| part(range, info.len())) {
        Range::Whole => (StatusCode::OK, 0, info.len()),
        Range::Part(start, end) => {
            put(&mut headers, header::CONTENT_RANGE, &format!("bytes {start}-{end}/{}", info.len()));
            (StatusCode::PARTIAL_CONTENT, start, end - start + 1)
        }
        Range::Nowhere => {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
            put(&mut headers, header::CONTENT_RANGE, &format!("bytes */{}", info.len()));
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, headers, nothing()).into_response());
        }
    };
    put(&mut headers, header::CONTENT_LENGTH, &length.to_string());
    let mut content = tokio::fs::File::open(&path).await?;
    content.seek(SeekFrom::Start(start)).await?;
    Ok((status, headers, Body::from_stream(ReaderStream::new(content.take(length)))).into_response())
}

/// Undoes `%20` and the like. A `%` that stands for nothing makes the name wrong.
fn decoded(raw: &str) -> Option<String> {
    static STRAY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"%(?:$|.$|[^0-9A-Fa-f]|.[^0-9A-Fa-f])").unwrap());
    let name = percent_decode_str(raw).decode_utf8().ok()?;
    (!STRAY.is_match(raw)).then(|| name.into_owned())
}

/// An empty body whose size is not announced: here a size would be taken for that of the file.
fn nothing() -> Body {
    Body::from_stream(tokio_util::io::ReaderStream::new(tokio::io::empty()))
}

/// Where `name` leads, if that is inside the folder. Links are followed first.
fn find(location: &Location, name: &str) -> Option<PathBuf> {
    if name.contains('\0') {
        return None;
    }
    let here = Path::new(&location.directory);
    let path = PathBuf::from(Location::new(here.join(name)).directory);
    let target = path.starts_with(here).then(|| path.canonicalize().ok()).flatten()?;
    target.starts_with(real(here)).then_some(target)
}

fn put(headers: &mut HeaderMap, name: HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        headers.insert(name, value);
    }
}

/// A file is always a download, never a page that a browser would run.
fn describe(headers: &mut HeaderMap, name: &str, path: &Path) {
    let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or_default();
    let mime = match extension {
        // The table knows this kind of video under another name.
        "ts" => "video/mp2t".to_owned(),
        other => mime_guess::from_ext(other).first_or_octet_stream().essence_str().to_owned(),
    };
    let active =
        mime == "text/html" || mime.ends_with("javascript") || mime.ends_with("/xml") || mime.ends_with("+xml");
    put(headers, header::CONTENT_TYPE, if active { "text/plain; charset=utf-8" } else { &mime });
    let name = Path::new(name).file_name().map(|name| name.to_string_lossy()).unwrap_or_default();
    let plain = |c: char| if matches!(c, ' '..='~') && !matches!(c, '"' | '\\' | '%') { c } else { '_' };
    let (simple, exact) = (name.chars().map(plain).collect::<String>(), utf8_percent_encode(&name, NAME));
    let disposition = format!("attachment; filename=\"{simple}\"; filename*=UTF-8''{exact}");
    put(headers, header::CONTENT_DISPOSITION, &disposition);
    let policy = HeaderValue::from_static("default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
    headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
}

/// What tells one state of a file from another.
struct Version {
    size: u64,
    changed: Option<SystemTime>,
}

impl Version {
    fn tag(&self) -> String {
        let since = self.changed.and_then(|time| time.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
        format!("W/\"{:x}-{:x}\"", self.size, since.as_millis())
    }

    /// Dates in headers have no milliseconds.
    fn seconds(&self) -> Option<SystemTime> {
        let since = self.changed?.duration_since(UNIX_EPOCH).ok()?;
        Some(UNIX_EPOCH + Duration::from_secs(since.as_secs()))
    }

    /// The agent may change the file at any time, so clients have to ask again.
    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-cache, no-transform"));
        put(&mut headers, header::ETAG, &self.tag());
        if let Some(changed) = self.changed {
            put(&mut headers, header::LAST_MODIFIED, &httpdate::fmt_http_date(changed));
        }
        headers
    }

    /// Whether the client has this version already.
    fn is_known(&self, asked: &HeaderMap) -> bool {
        let text = |name| asked.get(name).and_then(|value| value.to_str().ok());
        if let Some(tags) = text(header::IF_NONE_MATCH) {
            return tags.split(',').any(|tag| tag.trim() == "*" || same_tag(tag, &self.tag()));
        }
        let since = text(header::IF_MODIFIED_SINCE).and_then(|date| httpdate::parse_http_date(date).ok());
        since.zip(self.seconds()).is_some_and(|(since, changed)| changed <= since)
    }

    /// Whether the client wants the rest of this version.
    fn is_same(&self, asked: &HeaderMap) -> bool {
        let Some(wanted) = asked.get(header::IF_RANGE).and_then(|value| value.to_str().ok()) else { return true };
        if wanted.contains('"') {
            return same_tag(wanted, &self.tag());
        }
        httpdate::parse_http_date(wanted).is_ok_and(|date| self.seconds() == Some(date))
    }
}

fn same_tag(a: &str, b: &str) -> bool {
    a.trim().trim_start_matches("W/") == b.trim().trim_start_matches("W/")
}

#[derive(Debug, PartialEq)]
enum Range {
    Whole,
    /// From one byte to another, both included.
    Part(u64, u64),
    Nowhere,
}

/// Reads `bytes=1-5`. Whatever else a client may ask for, it gets the whole file.
fn part(wanted: &str, size: u64) -> Range {
    static BYTES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^bytes=\s*(\d*)\s*-\s*(\d*)\s*$").unwrap());
    let Some(found) = BYTES.captures(wanted.trim()) else { return Range::Whole };
    let number = |index: usize| found[index].parse::<u64>().ok();
    let (start, end) = match (number(1), number(2)) {
        (None, None) => return Range::Whole,
        (None, Some(0)) => return Range::Nowhere,
        (None, Some(last)) => (size.saturating_sub(last), size.saturating_sub(1)),
        (Some(start), end) => (start, end.unwrap_or(u64::MAX)),
    };
    if start > end || start >= size { Range::Nowhere } else { Range::Part(start, end.min(size - 1)) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(part("bytes=0-2", 8), Range::Part(0, 2));
        assert_eq!(part("bytes=4-", 8), Range::Part(4, 7));
        assert_eq!(part("bytes=-3", 8), Range::Part(5, 7));
        assert_eq!(part("bytes=2-999", 8), Range::Part(2, 7));
        assert_eq!(part("bytes=0-1,3-4", 8), Range::Whole);
        assert_eq!(part("bytes=-", 8), Range::Whole);
        for wanted in ["bytes=8-9", "bytes=5-2", "bytes=-0"] {
            assert_eq!(part(wanted, 8), Range::Nowhere, "{wanted}");
        }
        assert_eq!(part("bytes=-3", 0), Range::Nowhere);
    }
}
