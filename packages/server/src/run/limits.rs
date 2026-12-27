//! What providers have refused before: too many pictures or too many bytes. The next request carries less.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use opencode_ai::{AiError, AiErrorReason};
use regex::Regex;

use super::sight::Kind;
use crate::model::Chosen;

pub const KINDS: [Kind; 4] = [Kind::Image, Kind::Pdf, Kind::Video, Kind::Audio];

/// What is above `most` is brought down to `keep`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Window {
    pub most: usize,
    pub keep: usize,
}

impl Window {
    /// Some room below the limit, so that the start of the conversation does not change with every new picture.
    fn below(most: usize) -> Self {
        Self { most, keep: if most <= 1 { most } else { (most * 3 / 4).max(1) } }
    }
}

type Counts = [Option<Window>; 4];

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Bounds {
    /// For each of `KINDS`.
    pub counts: Counts,
    /// Bytes of all together.
    pub bytes: Option<Window>,
}

/// What a request carried: how many of each of `KINDS`, and their bytes.
#[derive(Debug, Clone, Copy, Default)]
pub struct Sent {
    pub counts: [usize; 4],
    pub bytes: usize,
}

/// By where the request went: the provider, the model and the address.
type Route = String;

#[derive(Debug, Default)]
struct Known {
    /// Limits that a provider has named hold for everybody.
    routes: HashMap<Route, Counts>,
    /// Guesses, and limits on a single message.
    sessions: HashMap<String, HashMap<Route, Bounds>>,
}

#[derive(Debug, Default)]
pub struct Limits(Mutex<Known>);

fn pattern(text: &str) -> Regex {
    Regex::new(&format!("(?i){text}")).expect("a valid pattern")
}

static NAMES: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
        r"\bimages?\b|\btoo_many_images\b",
        r"\bpdfs?\b|\bdocuments?\b|\btoo_many_pdfs\b",
        r"\bvideos?\b|\btoo_many_videos\b",
        r"\baudios?\b|\btoo_many_audios\b",
    ]
    .map(pattern)
});

static NUMBERS: LazyLock<[Regex; 5]> = LazyLock::new(|| {
    [
        r"\bmax(?:imum)?(?:\s+allowed)?(?:\s+(?:number\s+of\s+)?(?:images?|pdfs?|documents?|videos?|audios?))?(?:\s+for\s+model\s+\S+)?(?:\s+(?:of|is))?(?:\s*:\s*|\s*\(\s*|\s+)(\d+)\b",
        r"\bat most (\d+) (?:new )?(?:image|pdf|document|video|audio)(?:s|\(s\))?\b",
        r"\b(?:\d+|images?|pdfs?|documents?|pages?|videos?|audios?)\s*>\s*(\d+)\b",
        r"\blimit\s*(?:of\s+|\(\s*)(\d+)\b",
        r"\bmay include (one|\d+) (?:images?|pdfs?|documents?|videos?|audios?)\b",
    ]
    .map(pattern)
});

static ONE_MESSAGE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\bper (?:turn|message)\b"));

/// What a provider complains about, and how many it takes if it says so.
fn read(complaint: &str) -> ([bool; 4], Option<usize>) {
    let mut kinds = [0, 1, 2, 3].map(|index: usize| NAMES[index].is_match(complaint));
    if kinds == [false; 4] {
        kinds = [true; 4];
    }
    let number = NUMBERS.iter().find_map(|pattern| Some(pattern.captures(complaint)?.get(1)?.as_str().to_owned()));
    let number = number.and_then(|text| if text.eq_ignore_ascii_case("one") { Some(1) } else { text.parse().ok() });
    (kinds, number)
}

fn tighter(one: Option<Window>, other: Option<Window>) -> Option<Window> {
    match (one, other) {
        (Some(one), Some(other)) => Some(if other.most < one.most { other } else { one }),
        (one, other) => one.or(other),
    }
}

impl Limits {
    pub fn bounds(&self, session: &str, model: &Chosen) -> Bounds {
        let (known, route) = (self.0.lock().unwrap(), model.route());
        let mut bounds = known.sessions.get(session).and_then(|routes| routes.get(&route)).copied().unwrap_or_default();
        let shared = known.routes.get(&route).copied().unwrap_or_default();
        bounds.counts = std::array::from_fn(|index| tighter(shared[index], bounds.counts[index]));
        bounds
    }

    /// Learns from a refusal. Says whether another try carries less.
    pub fn learn(&self, session: &str, model: &Chosen, error: &AiError, sent: &Sent) -> bool {
        let route = model.route();
        match error.reason() {
            AiErrorReason::MediaLimit => {
                let body = error.body().map(|body| format!("\n{body}")).unwrap_or_default();
                self.fewer(session, route, &format!("{}{body}", error.message()), &sent.counts)
            }
            AiErrorReason::PayloadTooLarge => self.lighter(session, route, sent.bytes),
            _ => false,
        }
    }

    fn fewer(&self, session: &str, route: Route, complaint: &str, sent: &[usize; 4]) -> bool {
        let (kinds, number) = read(complaint);
        let is_shared = !ONE_MESSAGE.is_match(complaint);
        let known = &mut *self.0.lock().unwrap();
        let mut shared = known.routes.get(&route).copied().unwrap_or_default();
        let routes = known.sessions.entry(session.to_owned()).or_default();
        let mut own = routes.get(&route).copied().unwrap_or_default();
        let mut helps = false;
        for (index, sent) in sent.iter().copied().enumerate().filter(|(index, sent)| kinds[*index] && *sent > 0) {
            let before = tighter(shared[index], own.counts[index]).map(|window| window.most);
            let is_lower = |most: usize| before.is_none_or(|before| most < before);
            // Another session has learned it in the meantime.
            if before.is_some_and(|before| before < sent && number.is_none_or(|number| number >= before)) {
                helps = true;
                continue;
            }
            if let Some(number) = number.filter(|number| *number < sent && is_lower(*number)) {
                *(if is_shared { &mut shared[index] } else { &mut own.counts[index] }) = Some(Window::below(number));
                helps = true;
                continue;
            }
            let half = match sent {
                1 if number == Some(0) => 0,
                1 => continue,
                _ => (before.map_or(sent, |before| before.min(sent)) / 2).max(1),
            };
            if is_lower(half) {
                own.counts[index] = Some(Window::below(half));
                helps = true;
            }
        }
        if helps {
            known.routes.insert(route.clone(), shared);
            routes.insert(route, own);
        }
        helps
    }

    fn lighter(&self, session: &str, route: Route, sent: usize) -> bool {
        let known = &mut *self.0.lock().unwrap();
        let own = known.sessions.entry(session.to_owned()).or_default().entry(route).or_default();
        let before = own.bytes.map_or(sent, |window| window.most.min(sent));
        if sent == 0 || before == 0 {
            return false;
        }
        own.bytes = Some(Window { most: before - 1, keep: (before - 1) / 2 });
        true
    }

    /// After a summary there is less to send.
    pub fn forget(&self, session: &str) {
        self.0.lock().unwrap().sessions.remove(session);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complaints() {
        let images = [true, false, false, false];
        for (text, kinds, number) in [
            ("Too many images: maximum allowed is 2", images, Some(2)),
            ("At most 5 image(s) may be provided", images, Some(5)),
            ("messages: 120 images > 100", images, Some(100)),
            ("You may include one PDF per message", [false, true, false, false], Some(1)),
            ("too_many_images", images, None),
            ("too much of everything", [true; 4], None),
        ] {
            assert_eq!(read(text), (kinds, number), "{text}");
        }
    }

    #[test]
    fn guesses_get_smaller() {
        let limits = Limits::default();
        let own = || limits.0.lock().unwrap().sessions["s"]["r"];
        assert!(limits.fewer("s", "r".to_owned(), "too many images", &[9, 0, 0, 0]));
        assert_eq!(own().counts[0], Some(Window { most: 4, keep: 3 }));
        assert!(limits.fewer("s", "r".to_owned(), "too many images", &[4, 0, 0, 0]));
        assert_eq!(own().counts[0], Some(Window { most: 2, keep: 1 }));
        assert!(!limits.fewer("s", "r".to_owned(), "too many images", &[1, 0, 0, 0]));
        assert!(limits.fewer("s", "r".to_owned(), "maximum of 3 videos", &[0, 0, 5, 0]));
        assert_eq!(limits.0.lock().unwrap().routes["r"][2], Some(Window { most: 3, keep: 2 }));

        assert!(limits.lighter("s", "r".to_owned(), 100));
        assert_eq!(own().bytes, Some(Window { most: 99, keep: 49 }));
        assert!(!limits.lighter("t", "r".to_owned(), 0));
    }
}
