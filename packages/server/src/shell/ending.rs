//! What there is to tell about a command that ended.

use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use super::Info;
use crate::session::message::Native;
use crate::tool::output::{Room, ends};

pub struct Ending {
    /// What the command printed, or its start and end if that is a lot.
    pub shown: String,
    pub truncated: bool,
    /// How it ended, if not well.
    pub notice: Option<String>,
    exit: Option<i32>,
    signal: Option<&'static str>,
    timed_out: bool,
}

impl Ending {
    /// `limit` is the time after which the command was stopped, if that is why it ended.
    pub async fn read(info: &Info, limit: Option<Duration>) -> Self {
        let (shown, truncated) = capture(info).await;
        let notice = match (limit, info.exit) {
            (Some(limit), _) => Some(format!(
                "Command timed out after {} seconds. If it needs longer and isn't waiting for input, rerun with a \
                 larger timeout.\nExit code: {}",
                limit.as_secs_f64(),
                code(info)
            )),
            (None, Some(0)) => None,
            _ => Some(format!("Exit code: {}", code(info))),
        };
        Self { shown, truncated, notice, exit: info.exit, signal: info.signal, timed_out: limit.is_some() }
    }

    /// The output, or a remark that there was none.
    pub fn text(&self) -> &str {
        match (self.shown.is_empty(), self.exit) {
            (false, _) => &self.shown,
            (true, Some(0)) => "(no output, exit code 0)",
            (true, _) => "(no output)",
        }
    }

    /// The output and how the command ended.
    pub fn full_text(&self) -> String {
        [Some(self.text()), self.notice.as_deref()].into_iter().flatten().collect::<Vec<_>>().join("\n\n")
    }

    pub fn metadata(&self) -> Native {
        let mut metadata = Native::from_iter([("truncated".to_owned(), self.truncated.into())]);
        metadata.extend(self.exit.map(|exit| ("exit".to_owned(), exit.into())));
        metadata.extend(self.signal.map(|signal| ("signal".to_owned(), signal.into())));
        metadata.extend(self.timed_out.then(|| ("timeout".to_owned(), true.into())));
        metadata
    }
}

/// The way a finished command is told to the model. `id` is that of the job, for a command that ran as one.
pub fn report(info: &Info, id: Option<&str>, state: &str, text: &str, ending: Option<&Ending>) -> (String, Value) {
    let attributes =
        format!("kind=\"shell\" id=\"{}\" state=\"{state}\" command=\"{}\"", id.unwrap_or(&info.id), info.command);
    let mut metadata =
        Native::from_iter([("source".to_owned(), "shell".into()), ("shellID".to_owned(), json!(info.id))]);
    metadata.extend(id.map(|id| ("jobID".to_owned(), id.into())));
    metadata.insert("state".to_owned(), state.into());
    metadata.extend(ending.map(Ending::metadata).unwrap_or_default());
    if let Some(ending) = ending.filter(|_| id.is_some()) {
        // Lets a client tell the output from the notice behind it. JavaScript counts in UTF-16.
        metadata.insert("outputLength".to_owned(), ending.text().encode_utf16().count().into());
    }
    (crate::job::result(&attributes, text), metadata.into())
}

fn code(info: &Info) -> String {
    match (info.exit, info.signal) {
        (Some(exit), _) => exit.to_string(),
        (None, Some(name)) => match name.parse::<nix::sys::signal::Signal>() {
            Ok(signal) => format!("{} ({name})", 128 + signal as i32),
            Err(_) => "unknown".to_owned(),
        },
        (None, None) => "unknown".to_owned(),
    }
}

/// What a command printed, or its start and end if that is a lot.
pub async fn capture(info: &Info) -> (String, bool) {
    capture_up_to(&info.file, info.room).await
}

/// The same with more room or less.
pub async fn capture_up_to(file: &Path, room: Room) -> (String, bool) {
    let path = file.to_owned();
    let read = tokio::task::spawn_blocking(move || read_ends(&path, room)).await;
    match read {
        Ok(Ok(found)) => found,
        _ => ("Shell command output is no longer available.".to_owned(), false),
    }
}

fn read_ends(path: &Path, room: Room) -> std::io::Result<(String, bool)> {
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let edge = room.bytes as u64;
    let mut head = vec![];
    file.by_ref().take(edge + 4).read_to_end(&mut head)?;
    let mut lines = 0;
    let mut last = b'\n';
    file.seek(SeekFrom::Start(0))?;
    let mut input = BufReader::with_capacity(1 << 16, file.by_ref().take(size));
    loop {
        let bytes = input.fill_buf()?;
        let Some(end) = bytes.last() else { break };
        last = *end;
        lines += bytes.iter().filter(|byte| **byte == b'\n').count();
        let used = bytes.len();
        input.consume(used);
    }
    lines += usize::from(last != b'\n');
    if size <= edge && lines <= room.lines {
        return Ok((String::from_utf8_lossy(&head).into_owned(), false));
    }
    let from = size.saturating_sub(edge + 4);
    file.seek(SeekFrom::Start(from))?;
    let mut tail = vec![];
    file.take(size - from).read_to_end(&mut tail)?;
    let ends = ends(&head, &tail, from as usize, size as usize, room);
    Ok((ends.show(Some(lines), &format!("full output saved to {}", path.display())), true))
}
