//! Copies the conversation of one session into a new one.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::to_value;

use super::instruction::{Entry, Hashes, State};
use super::{Boundary, get, transcript};
use crate::error::Result;

/// Stores the new session `line.session` with the messages of `parent` up to `boundary`. Whatever is still being
/// worked on there is left out.
pub(super) fn apply(
    db: &Connection,
    line: &transcript::Line,
    parent: &str,
    boundary: &Boundary,
    newest: Option<Hashes>,
    entries: &[Entry],
) -> Result<()> {
    let new = line.session;
    let slug = super::slug();
    db.execute(
        "INSERT INTO session_v2 (id, fork_session_id, fork_boundary, project_id, slug, directory, path,
                                 title, agent, model, metadata, permission, version, time_created, time_updated)
         SELECT ?1, id, ?3, project_id, ?4, directory, path, ?5, agent, model, metadata, permission,
                version, ?6, ?6 FROM session_v2 WHERE id = ?2",
        params![new, parent, to_value(boundary)?, slug, get(db, parent)?.title.map(|title| retitled(&title)), line.now],
    )?;
    for entry in entries {
        let value = (!entry.removed).then(|| entry.value.to_string());
        db.execute(
            "INSERT INTO instruction_entry (session_id, key, value, removed, time_created, time_updated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![new, entry.key, value, entry.removed, line.now],
        )?;
    }

    let (compare, message) = match boundary {
        Boundary::Before { message } => ("<", message),
        Boundary::Through { message } => ("<=", message),
    };
    let last: Option<i64> = db.query_row(
        &format!(
            "SELECT MAX(seq) FROM session_message
             WHERE session_id = ?1 AND seq {compare} (SELECT seq FROM session_message WHERE id = ?2)"
        ),
        [parent, message],
        |row| row.get(0),
    )?;
    if let Some(last) = last {
        copy_messages(db, line, parent, last)?;
        // New events come after the copied ones.
        db.execute("UPDATE event_sequence SET seq = MAX(seq, ?2) WHERE aggregate_id = ?1", params![new, last])?;
    }

    // The system prompt stays the same as in the original, so that the provider can reuse what it has read. If the
    // original has been summarised since, nobody knows that prompt any more, and the newest one replaces all notices.
    let known = match (State::load(db, parent)?, last) {
        (Some(state), Some(last)) => state.at(db, parent, last)?,
        _ => None,
    };
    match (known, newest) {
        (Some(state), _) => state.save(db, new),
        (None, Some(newest)) => State::new(line.seq.max(last.map_or(0, |last| last + 1)), newest).save(db, new),
        (None, None) => Ok(()),
    }
}

fn copy_messages(db: &Connection, line: &transcript::Line, parent: &str, last: i64) -> Result<()> {
    let new = line.session;
    let id = format!("{}_", line.id);
    db.execute(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         SELECT ?3 || seq, ?1, type, seq, time_created, time_updated, data FROM session_message
         WHERE session_id = ?2 AND seq <= ?4 AND CASE type
             WHEN 'assistant' THEN data ->> '$.time.completed' IS NOT NULL
             WHEN 'shell' THEN data ->> '$.status' <> 'running'
             WHEN 'compaction' THEN data ->> '$.status' <> 'running'
             ELSE TRUE END",
        params![new, parent, id, last],
    )?;
    db.execute(
        "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
         SELECT ?3 || m.seq, ?1, p.ordinal, p.type, p.call_id, p.time_created, p.time_updated, p.data
         FROM session_part p JOIN session_message m ON m.id = p.message_id
         WHERE m.session_id = ?2 AND EXISTS (SELECT 1 FROM session_message WHERE id = ?3 || m.seq)",
        params![new, parent, id],
    )?;
    // A summary names the first message that it keeps, and that one has another ID now.
    db.execute(
        "UPDATE session_message SET data = json_set(session_message.data, '$.metadata.keepID', ?2 || kept.seq)
         FROM session_message kept WHERE session_message.session_id = ?1 AND session_message.type = 'compaction'
         AND kept.session_id = ?3 AND kept.id = session_message.data ->> '$.metadata.keepID'",
        params![new, id, parent],
    )?;
    Ok(())
}

/// `Title` becomes `Title (fork #1)`, and that one `Title (fork #2)`.
fn retitled(title: &str) -> String {
    let numbered = || {
        let (name, rest) = title.rsplit_once(" (fork #")?;
        Some((name, rest.strip_suffix(')')?.parse::<u64>().ok()?))
    };
    let (name, number) = numbered().unwrap_or((title, 0));
    format!("{name} (fork #{})", number + 1)
}

/// The boundary of a copy: before the message `before`, or everything there is.
pub fn boundary(db: &Connection, session: &str, before: Option<String>) -> Result<Boundary> {
    if let Some(message) = before {
        super::message::one(db, session, &message)?;
        return Ok(Boundary::Before { message });
    }
    let last = db
        .prepare_cached("SELECT id FROM session_message WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1")?
        .query_row([session], |row| row.get(0))
        .optional()?;
    let message = last.ok_or_else(|| crate::error::Error::NothingToFork(session.to_owned()))?;
    Ok(Boundary::Through { message })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        assert_eq!(retitled("a"), "a (fork #1)");
        assert_eq!(retitled("a (fork #9)"), "a (fork #10)");
        assert_eq!(retitled("a (fork #x)"), "a (fork #x) (fork #1)");
    }
}
