//! Pictures, sounds and documents in a request: those the model cannot take are replaced by a note, and so are the
//! oldest when there are too many.

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use opencode_ai as ai;

use super::limits::{Bounds, KINDS, Sent};
use crate::media;
use crate::model::Chosen;

const MIB: usize = 1024 * 1024;
/// How much may go along. When it gets too much, more than necessary is left out, so that the start of the
/// conversation does not change with every request.
const PICTURES: Budget = Budget { most: (25 * MIB, usize::MAX), keep: (15 * MIB, usize::MAX) };
const RECORDINGS: Budget = Budget { most: (60 * MIB, 4), keep: (30 * MIB, 2) };

/// Bytes and number.
struct Budget {
    most: (usize, usize),
    keep: (usize, usize),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Image,
    Audio,
    Video,
    Pdf,
}

impl Kind {
    fn of(mime: &str) -> Option<Self> {
        match mime.split_once('/')? {
            ("image", _) => Some(Self::Image),
            ("audio", _) => Some(Self::Audio),
            ("video", _) => Some(Self::Video),
            ("application", "pdf") => Some(Self::Pdf),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Pdf => "pdf",
        }
    }
}

struct Seen<'a> {
    mime: String,
    name: Option<&'a str>,
    /// In base64. Nothing if it is only an address.
    data: Option<&'a str>,
    size: usize,
}

enum Change {
    None,
    Mime(&'static str),
    Note(String),
}

/// The type without what may stand behind it.
fn essence(mime: &str) -> String {
    mime.split(';').next().unwrap_or_default().trim().to_lowercase()
}

fn each_in_result(result: &mut ai::ToolResultPart, look: &mut impl FnMut(&Seen) -> Change) {
    let ai::ToolResultValue::Content { value } = &mut result.result else { return };
    for part in value {
        let ai::ToolResultContentPart::File { uri, mime, filename, .. } = part else { continue };
        let address = uri.as_deref().unwrap_or_default();
        let data = address.strip_prefix("data:").and_then(|rest| rest.split_once(";base64,"));
        let data = data.map(|(_, data)| data);
        let size = if data.is_some() { address.len() } else { 0 };
        match look(&Seen { mime: essence(mime), name: filename.as_deref(), data, size }) {
            Change::None => {}
            Change::Mime(right) => {
                *uri = data.map(|data| format!("data:{right};base64,{data}"));
                *mime = right.to_owned();
            }
            Change::Note(text) => *part = ai::ToolResultContentPart::Text { text },
        }
    }
}

/// Calls `look` for everything that is not text, and does what it says.
fn each(messages: &mut [ai::Message], mut look: impl FnMut(&Seen) -> Change) {
    let mut parts = vec![];
    for message in messages {
        match message {
            ai::Message::System(_) => {}
            ai::Message::User(message) => parts.extend(&mut message.content),
            ai::Message::Tool(message) => {
                message.content.iter_mut().for_each(|result| each_in_result(result, &mut look))
            }
            ai::Message::Assistant(message) => {
                for part in &mut message.content {
                    if let ai::AssistantContentPart::ToolResult(result) = part {
                        each_in_result(result, &mut look);
                    }
                }
            }
        }
        for part in parts.drain(..) {
            let ai::UserContentPart::Media(media) = part else { continue };
            let data = match &media.media.source {
                ai::MediaSource::Base64 { data } => Some(data.as_str()),
                _ => None,
            };
            let mime = essence(&media.media.media_type);
            let size = data.map_or(0, str::len);
            match look(&Seen { mime, name: media.filename.as_deref(), data, size }) {
                Change::None => {}
                Change::Mime(right) => media.media.media_type = right.to_owned(),
                Change::Note(text) => *part = ai::UserContentPart::Text(ai::TextPart::new(text)),
            }
        }
    }
}

/// Makes the messages fit for the model.
pub fn fit(messages: &mut [ai::Message], model: &Chosen, bounds: &Bounds) {
    let api = model.handle.api().name().to_owned();
    each(messages, |seen| judge(seen, model, &api));
    thin_out(messages, &PICTURES, |kind| kind == Kind::Image);
    thin_out(messages, &RECORDINGS, |kind| matches!(kind, Kind::Audio | Kind::Video));
    for (own, window) in KINDS.into_iter().zip(bounds.counts) {
        if let Some(window) = window {
            let budget = Budget { most: (usize::MAX, window.most), keep: (usize::MAX, window.keep) };
            thin_out(messages, &budget, |kind| kind == own);
        }
    }
    if let Some(window) = bounds.bytes {
        thin_out(messages, &Budget { most: (window.most, usize::MAX), keep: (window.keep, usize::MAX) }, |_| true);
    }
}

pub fn measure(messages: &mut [ai::Message]) -> Sent {
    let mut sent = Sent::default();
    each(messages, |seen| {
        if let Some(index) = Kind::of(&seen.mime).and_then(|kind| KINDS.iter().position(|one| *one == kind)) {
            sent.counts[index] += 1;
            sent.bytes += seen.size;
        }
        Change::None
    });
    sent
}

fn judge(seen: &Seen, model: &Chosen, api: &str) -> Change {
    let Some(kind) = Kind::of(&seen.mime) else { return Change::None };
    let label = seen.name.map_or_else(|| kind.name().to_owned(), |name| format!("\"{name}\""));
    let refuse = |why: String| Change::Note(format!("ERROR: Cannot read {label} ({why}). Inform the user."));
    let mut real = None;
    if let Some(data) = seen.data.filter(|_| kind == Kind::Image) {
        // The start is enough to tell what it is.
        let start = data.get(..64).unwrap_or(data);
        let Ok(start) = BASE64_STANDARD.decode(start) else {
            return refuse("the image data is empty or not valid base64".to_owned());
        };
        if start.is_empty() {
            return refuse("the image data is empty or not valid base64".to_owned());
        }
        real = media::sniff(&start);
        if let Some(other) = real.filter(|mime| !mime.starts_with("image/")) {
            return refuse(format!("unsupported image format: {other}"));
        }
    }
    // Some interfaces cannot carry sound, whatever the model understands.
    let is_carried = match kind {
        Kind::Audio => ["generate-content", "interactions", "responses"].contains(&api),
        Kind::Video => ["generate-content", "interactions"].contains(&api),
        Kind::Image | Kind::Pdf => true,
    };
    let is_known = model.capabilities.input.iter().any(|input| input.starts_with(kind.name()));
    if !is_carried || !is_known {
        return refuse(format!("this model does not support {} input", kind.name()));
    }
    real.filter(|real| *real != seen.mime).map_or(Change::None, Change::Mime)
}

fn thin_out(messages: &mut [ai::Message], budget: &Budget, counts: impl Fn(Kind) -> bool) {
    let mut sizes = vec![];
    each(messages, |seen| {
        sizes.extend(Kind::of(&seen.mime).filter(|kind| counts(*kind)).map(|_| seen.size));
        Change::None
    });
    let gone = too_many(&sizes, budget);
    let mut index = 0;
    each(messages, |seen| {
        let Some(kind) = Kind::of(&seen.mime).filter(|kind| counts(*kind)) else { return Change::None };
        index += 1;
        let is_free = budget.most.1 == usize::MAX && seen.size == 0;
        if index > gone || is_free { Change::None } else { Change::Note(farewell(kind, seen.name)) }
    });
}

/// How many of the oldest have to go. The same sizes with more behind them give the same answer for long.
fn too_many(sizes: &[usize], budget: &Budget) -> usize {
    let (mut cut, mut kept) = (0, 0);
    for (index, size) in sizes.iter().enumerate() {
        kept += size;
        if kept <= budget.most.0 && index + 1 - cut <= budget.most.1 {
            continue;
        }
        while kept > budget.keep.0 || index + 1 - cut > budget.keep.1 {
            kept -= sizes[cut];
            cut += 1;
        }
    }
    cut
}

fn farewell(kind: Kind, name: Option<&str>) -> String {
    let reason = "was removed to reduce the request size and is no longer";
    let careful = "Do not make claims about its contents from memory. If needed,";
    if kind == Kind::Image {
        return format!(
            "[This image {reason} visible. {careful} retrieve it again with an available tool or ask the user to \
             attach it again.]"
        );
    }
    let file = name.unwrap_or("the file");
    let label = if kind == Kind::Pdf { "PDF" } else { kind.name() };
    format!("[This {label} {reason} available. {careful} read {file} again or ask the user to attach it again.]")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_oldest_go_first() {
        let budget = Budget { most: (10, 4), keep: (5, 2) };
        assert_eq!(too_many(&[3, 3, 3], &budget), 0);
        assert_eq!(too_many(&[3, 3, 3, 3], &budget), 3);
        // One more does not move the cut.
        assert_eq!(too_many(&[3, 3, 3, 3, 3], &budget), 3);
        assert_eq!(too_many(&[0, 0, 0, 0, 0], &budget), 3);
    }
}
