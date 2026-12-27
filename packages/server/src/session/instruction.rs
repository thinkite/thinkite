//! Which instructions the model was told, and when. The texts themselves are kept once, under their hash.
//!
//! The system prompt keeps the versions from the start of an epoch. A notice in the conversation tells each change
//! after that. A new epoch begins when the conversation is summarised.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::message;
use crate::error::{Error, Result};
use crate::id;

/// The hash of each instruction.
pub type Hashes = Map<String, Value>;

const MAX_ENTRY: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct State {
    /// The number of the event the system prompt goes back to.
    pub epoch: i64,
    /// The number of the last event that told something new.
    through: i64,
    pub initial: Hashes,
    pub current: Hashes,
}

impl State {
    pub fn new(epoch: i64, hashes: Hashes) -> Self {
        Self { epoch, through: epoch, initial: hashes.clone(), current: hashes }
    }

    pub fn load(db: &Connection, session: &str) -> Result<Option<Self>> {
        let mut statement = db.prepare_cached(
            "SELECT epoch_start, through_seq, initial_values, current_values FROM instruction_state
             WHERE session_id = ?1",
        )?;
        let row: Option<(i64, i64, Value, Value)> = statement.query_row([session], |row| row.try_into()).optional()?;
        let Some((epoch, through, initial, current)) = row else { return Ok(None) };
        let (initial, current) = (serde_json::from_value(initial)?, serde_json::from_value(current)?);
        Ok(Some(Self { epoch, through, initial, current }))
    }

    pub fn save(self, db: &Connection, session: &str) -> Result<()> {
        db.prepare_cached(
            "INSERT INTO instruction_state (session_id, epoch_start, through_seq, initial_values, current_values)
             VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (session_id) DO UPDATE
             SET epoch_start = ?2, through_seq = ?3, initial_values = ?4, current_values = ?5",
        )?
        .execute(params![
            session,
            self.epoch,
            self.through,
            Value::from(self.initial),
            Value::from(self.current)
        ])?;
        Ok(())
    }

    /// What the model knew right after the event `seq`. Nothing if that was before this epoch.
    pub fn at(self, db: &Connection, session: &str, seq: i64) -> Result<Option<Self>> {
        if seq < self.epoch {
            return Ok(None);
        }
        if seq >= self.through {
            return Ok(Some(self));
        }
        let mut then = Self::new(self.epoch, self.initial);
        for (seq, delta) in message::notices(db, session, self.epoch, seq)? {
            then.apply(seq, delta);
        }
        Ok(Some(then))
    }

    /// The event `seq` told these changes. An instruction that is gone says "removed".
    pub fn apply(&mut self, seq: i64, delta: Hashes) {
        for (key, hash) in delta {
            if hash == "removed" {
                self.current.shift_remove(&key);
            } else {
                self.current.insert(key, hash);
            }
        }
        self.through = seq;
    }
}

/// Forgets what was told from the event `boundary` on. The messages must still be there.
pub(super) fn rewind(db: &Connection, session: &str, boundary: i64) -> Result<()> {
    let Some(state) = State::load(db, session)? else { return Ok(()) };
    if state.through < boundary {
        return Ok(());
    }
    match state.at(db, session, boundary - 1)? {
        Some(state) => state.save(db, session),
        None => {
            db.execute("DELETE FROM instruction_state WHERE session_id = ?1", [session])?;
            Ok(())
        }
    }
}

/// From now on the system prompt holds the newest versions.
pub(super) fn begin_epoch(db: &Connection, session: &str, seq: i64) -> Result<()> {
    match State::load(db, session)? {
        Some(state) => State::new(seq, state.current).save(db, session),
        None => Ok(()),
    }
}

/// Something a client wants the model to know in this session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub key: String,
    /// Nothing once it was removed.
    pub value: Value,
    pub removed: bool,
}

/// All entries by name. Removed ones are kept, because the model has to be told.
pub fn entries(db: &Connection, session: &str) -> Result<Vec<Entry>> {
    let mut statement =
        db.prepare_cached("SELECT key, value, removed FROM instruction_entry WHERE session_id = ?1 ORDER BY key")?;
    let entry = |row: &rusqlite::Row| {
        let value: Option<Value> = row.get(1)?;
        Ok(Entry { key: row.get(0)?, value: value.unwrap_or_default(), removed: row.get(2)? })
    };
    Ok(statement.query_map([session], entry)?.collect::<Result<_, _>>()?)
}

pub fn put_entry(db: &Connection, session: &str, key: &str, value: &Value) -> Result<()> {
    let text = value.to_string();
    if text.len() > MAX_ENTRY {
        return Err(Error::TooLarge { actual: text.len(), most: MAX_ENTRY });
    }
    db.execute(
        "INSERT INTO instruction_entry (session_id, key, value, removed, time_created, time_updated)
         VALUES (?1, ?2, ?3, 0, ?4, ?4) ON CONFLICT (session_id, key) DO UPDATE
         SET value = ?3, removed = 0, time_updated = ?4 WHERE removed OR value IS NOT ?3",
        params![session, key, text, id::now()],
    )?;
    Ok(())
}

pub fn remove_entry(db: &Connection, session: &str, key: &str) -> Result<()> {
    db.execute(
        "UPDATE instruction_entry SET value = NULL, removed = 1, time_updated = ?3
         WHERE session_id = ?1 AND key = ?2 AND NOT removed",
        params![session, key, id::now()],
    )?;
    Ok(())
}
