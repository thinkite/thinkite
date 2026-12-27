//! What a turn did to the files.

use std::sync::Arc;

use rusqlite::Connection;

use super::Engine;
use crate::error::{Error, Result};
use crate::project::Location;
use crate::snapshot::{FileDiff, WHOLE_FILE};

/// The two snapshots to compare, and where they were taken.
#[derive(Debug, PartialEq)]
struct Range {
    from: String,
    to: Option<String>,
    /// The last step has not ended yet, so the files may be newer than `to`.
    open: bool,
    /// Nothing if the session never moved.
    location: Option<String>,
}

/// A line of the conversation that matters here.
struct Line {
    seq: i64,
    id: String,
    kind: Kind,
}

enum Kind {
    User,
    Idle,
    Step { start: Option<String>, end: Option<String>, completed: bool },
    Moved { from: Option<String>, to: Option<String> },
    Other,
}

impl Engine {
    /// The files that changed from the turn with the user's message `from` to the one with `to`. Without `from` it is
    /// the last turn.
    pub async fn turn_diff(
        self: &Arc<Self>,
        session: &str,
        from: Option<String>,
        to: Option<String>,
        context: Option<u32>,
    ) -> Result<Vec<FileDiff>> {
        let log = self.log(session).await?;
        let is_active = self.turns.is_busy(session);
        let id = log.session.clone();
        let find = move |db: &Connection| range(&id, &lines(db, &id)?, from.as_deref(), to.as_deref());
        let Some(range) = self.db.read(find).await? else { return Ok(vec![]) };
        let location = range.location.map_or(log.location, |directory| Location { directory });
        let Some(source) = self.source(&location).await? else { return Ok(vec![]) };
        let store = self.snapshots.store(&source.project.id, &source.repository);
        let now = if is_active && range.open { self.snapshots.take(&store).await } else { None };
        let Some(to) = now.or(range.to) else { return Ok(vec![]) };
        Ok(store.diff(&range.from, &to, context.unwrap_or(WHOLE_FILE), None).await?)
    }
}

fn lines(db: &Connection, session: &str) -> Result<Vec<Line>> {
    let mut statement = db.prepare_cached(
        "SELECT seq, id, type, data ->> '$.snapshot.start', data ->> '$.snapshot.end',
                data ->> '$.time.completed' IS NOT NULL, data ->> '$.previous.location.directory',
                data ->> '$.location.directory'
         FROM session_message WHERE session_id = ?1 ORDER BY seq",
    )?;
    let line = |row: &rusqlite::Row| {
        let kind = match row.get_ref(2)?.as_str()? {
            "user" => Kind::User,
            "idle" => Kind::Idle,
            "assistant" => Kind::Step { start: row.get(3)?, end: row.get(4)?, completed: row.get(5)? },
            "location-switched" => Kind::Moved { from: row.get(6)?, to: row.get(7)? },
            _ => Kind::Other,
        };
        Ok(Line { seq: row.get(0)?, id: row.get(1)?, kind })
    };
    Ok(statement.query_map([session], line)?.collect::<Result<_, _>>()?)
}

/// A turn begins with the first message after the session was last at rest and goes on until it rests again. Messages
/// that were sent in between belong to it.
fn range(session: &str, lines: &[Line], from: Option<&str>, to: Option<&str>) -> Result<Option<Range>> {
    let is_user = |line: &&Line| matches!(line.kind, Kind::User);
    let is_idle = |line: &&Line| matches!(line.kind, Kind::Idle);
    let find = |id: &str, field: &'static str| {
        let missing = || Error::MessageNotFound { session: session.to_owned(), message: id.to_owned() };
        let line = lines.iter().find(|line| line.id == id).ok_or_else(missing)?;
        match line.kind {
            Kind::User => Ok(line),
            _ => Err(Error::Field { message: format!("Message {id} is not a user message"), field }),
        }
    };
    let anchor = match from {
        Some(id) => find(id, "from")?,
        None => match lines.iter().rfind(is_user) {
            Some(line) => line,
            None => return Ok(None),
        },
    };
    let last = to.map(|id| find(id, "to")).transpose()?.unwrap_or(anchor);
    if last.seq < anchor.seq {
        let message = format!("Message {} precedes {}", last.id, anchor.id);
        return Err(Error::Field { message, field: "to" });
    }
    let rested = lines.iter().filter(is_idle).rfind(|line| line.seq < anchor.seq).map_or(-1, |line| line.seq);
    let begin = lines.iter().filter(is_user).find(|line| line.seq > rested).map_or(anchor.seq, |line| line.seq);
    let end = lines.iter().filter(is_idle).find(|line| line.seq > last.seq).map_or(i64::MAX, |line| line.seq);

    let steps: Vec<_> = lines
        .iter()
        .filter(|line| line.seq > begin && line.seq < end)
        .filter_map(|line| match &line.kind {
            Kind::Step { start, end, completed } => Some((line.seq, start, end, completed)),
            _ => None,
        })
        .collect();
    let from = steps.iter().find_map(|(_, start, ..)| start.as_ref());
    let (Some(first), Some(final_step), Some(from)) = (steps.first(), steps.last(), from) else { return Ok(None) };
    let moves = || {
        lines.iter().filter_map(|line| match &line.kind {
            Kind::Moved { from, to } => Some((line.seq, from, to)),
            _ => None,
        })
    };
    if moves().any(|(seq, ..)| seq > first.0 && seq < final_step.0) {
        return Err(Error::Field { message: "Turn range spans a location change".to_owned(), field: "to" });
    }
    let before = moves().rfind(|(seq, ..)| *seq < first.0).and_then(|(.., to)| to.clone());
    let after = || moves().find(|(seq, ..)| *seq > first.0).and_then(|(_, from, _)| from.clone());
    Ok(Some(Range {
        from: from.clone(),
        to: steps.iter().rev().find_map(|(_, _, end, _)| end.as_ref()).cloned(),
        open: !final_step.3,
        location: before.or_else(after),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `u1` is a message of the user, `i` rest, `sAB` a step from snapshot A to B, `mXY` a move from X to Y.
    fn lines(text: &str) -> Vec<Line> {
        let line = |(seq, word): (usize, &str)| {
            let letter = |at: usize| word.get(at..=at).map(str::to_owned);
            let kind = match &word[..1] {
                "u" => Kind::User,
                "i" => Kind::Idle,
                "s" => Kind::Step { start: letter(1), end: letter(2), completed: word.len() > 2 },
                _ => Kind::Moved { from: letter(1), to: letter(2) },
            };
            Line { seq: seq as i64, id: word.to_owned(), kind }
        };
        text.split_whitespace().enumerate().map(line).collect()
    }

    fn short(text: &str, from: Option<&str>, to: Option<&str>) -> String {
        match range("ses", &lines(text), from, to) {
            Ok(None) => "nothing".to_owned(),
            Ok(Some(range)) => {
                let end = range.to.unwrap_or_else(|| "?".to_owned());
                format!(
                    "{}{end}{}{}",
                    range.from,
                    if range.open { "+" } else { "" },
                    range.location.unwrap_or_default()
                )
            }
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn turns() {
        assert_eq!(short("", None, None), "nothing");
        assert_eq!(short("u1 sAB i u2 sBC u3 sCD i", None, None), "BD");
        assert_eq!(short("u1 sAB i u2 sBC u3 sCD i", Some("u1"), None), "AB");
        assert_eq!(short("u1 sAB i u2 sBC u3 sCD i", Some("u1"), Some("u2")), "AD");
        assert_eq!(short("u1 sAB i u2 sB", None, None), "B?+");
        assert_eq!(short("u1 sAB i u2 sBC i", Some("u2"), Some("u1")), "Message u1 precedes u2");
        assert_eq!(short("u1 sAB i", Some("sAB"), None), "Message sAB is not a user message");
        assert_eq!(short("u1 sAB i", Some("x"), None), "Message not found: x");
        assert_eq!(short("u1 sAB i mXY u2 sCD i", Some("u1"), None), "ABX");
        assert_eq!(short("u1 sAB i mXY u2 sCD i", None, None), "CDY");
        assert_eq!(short("u1 sAB mXY sCD i", None, None), "Turn range spans a location change");
    }
}
