//! Messages that wait until the agent takes them. A steering message joins the work at the next step; a queued one waits
//! until the work is done.

use rusqlite::{Connection, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::Result;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    Steer,
    Queue,
}

/// What waits that is not a message.
pub const COMPACTION: &str = "compaction";
pub const MOVE: &str = "move";

/// A message on its way into the conversation, or something else to do between two steps.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Item {
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
    pub delivery: Delivery,
}

impl Item {
    pub(super) fn is_message(&self) -> bool {
        self.kind != COMPACTION && self.kind != MOVE
    }

    fn steers(&self) -> bool {
        self.delivery == Delivery::Steer
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Waiting {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session: String,
    pub time: Value,
    #[serde(flatten)]
    pub item: Item,
}

const COLUMNS: &str = "SELECT id, session_id, type, payload, delivery, time_created FROM session_inbox";

fn waiting(row: &Row) -> rusqlite::Result<Waiting> {
    let delivery = if row.get::<_, String>(4)? == "queue" { Delivery::Queue } else { Delivery::Steer };
    Ok(Waiting {
        id: row.get(0)?,
        session: row.get(1)?,
        item: Item { kind: row.get(2)?, payload: row.get(3)?, delivery },
        time: json!({"created": row.get::<_, i64>(5)?}),
    })
}

/// Everything that waits, oldest first.
pub fn list(db: &Connection, session: &str) -> Result<Vec<Waiting>> {
    let mut statement = db.prepare_cached(&format!("{COLUMNS} WHERE session_id = ?1 ORDER BY enqueued_seq"))?;
    Ok(statement.query_map([session], waiting)?.collect::<Result<_, _>>()?)
}

pub fn find(db: &Connection, id: &str) -> Result<Option<Waiting>> {
    let mut statement = db.prepare_cached(&format!("{COLUMNS} WHERE id = ?1"))?;
    Ok(statement.query_map([id], waiting)?.next().transpose()?)
}

/// How much of the queue the agent may take. What steers it always takes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Reach {
    /// Nothing, in the middle of a turn.
    None,
    /// A summary or a move, but no message. The turn still goes on.
    Tasks,
    /// Whatever comes first.
    All,
}

/// What the agent does next.
#[derive(Debug, Clone)]
pub enum Next {
    Nothing,
    Messages(Vec<Waiting>),
    /// Summarise the conversation or move to another folder.
    Task(Waiting),
}

pub fn next(db: &Connection, session: &str, reach: Reach) -> Result<Next> {
    Ok(plan(list(db, session)?, reach))
}

impl Next {
    /// The first message or task, if there is something to do.
    pub fn head(&self) -> Option<&str> {
        match self {
            Self::Nothing => None,
            Self::Messages(all) => all.first().map(|waiting| waiting.id.as_str()),
            Self::Task(task) => Some(&task.id),
        }
    }
}

/// What steers comes first: a summary even before earlier messages, so that these stay word for word, but never across
/// a move. Of the queue only the head is taken.
fn plan(all: Vec<Waiting>, reach: Reach) -> Next {
    let steers = all.iter().filter(|waiting| waiting.item.steers());
    let messages: Vec<_> = steers.clone().take_while(|waiting| waiting.item.is_message()).cloned().collect();
    if let Some(task) = steers.clone().find(|waiting| !waiting.item.is_message())
        && (messages.is_empty() || task.item.kind == COMPACTION)
    {
        return Next::Task(task.clone());
    }
    if !messages.is_empty() {
        return Next::Messages(messages);
    }
    match all.into_iter().find(|waiting| !waiting.item.steers()) {
        Some(message) if message.item.is_message() && reach == Reach::All => Next::Messages(vec![message]),
        Some(task) if !task.item.is_message() && reach != Reach::None => Next::Task(task),
        _ => Next::Nothing,
    }
}

pub(super) fn add(db: &Connection, session: &str, id: &str, item: &Item, seq: i64, now: i64) -> Result<()> {
    db.execute(
        "INSERT INTO session_inbox (id, session_id, type, payload, delivery, enqueued_seq, time_created)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, session, item.kind, item.payload, delivery(item.delivery), seq, now],
    )?;
    Ok(())
}

pub(super) fn deliver_as(db: &Connection, id: &str, wanted: Delivery) -> Result<()> {
    db.execute("UPDATE session_inbox SET delivery = ?2 WHERE id = ?1", params![id, delivery(wanted)])?;
    Ok(())
}

pub(super) fn remove(db: &Connection, id: &str) -> Result<()> {
    db.execute("DELETE FROM session_inbox WHERE id = ?1", [id])?;
    Ok(())
}

fn delivery(delivery: Delivery) -> &'static str {
    match delivery {
        Delivery::Steer => "steer",
        Delivery::Queue => "queue",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each item is a letter: a message, or C and M for a summary and a move. Those in the queue have a dash.
    fn planned(items: &str, reach: Reach) -> String {
        let waiting = |name: &str| Waiting {
            id: name.trim_start_matches('-').to_owned(),
            session: String::new(),
            time: Value::Null,
            item: Item {
                kind: match name.trim_start_matches('-') {
                    "C" => COMPACTION.to_owned(),
                    "M" => MOVE.to_owned(),
                    _ => "user".to_owned(),
                },
                payload: Value::Null,
                delivery: if name.starts_with('-') { Delivery::Queue } else { Delivery::Steer },
            },
        };
        match plan(items.split_whitespace().map(waiting).collect(), reach) {
            Next::Nothing => String::new(),
            Next::Messages(all) => all.into_iter().map(|waiting| waiting.id).collect(),
            Next::Task(task) => task.id,
        }
    }

    #[test]
    fn order_of_the_inbox() {
        assert_eq!(planned("a -b c", Reach::None), "ac");
        assert_eq!(planned("a C b", Reach::None), "C");
        assert_eq!(planned("a M C b", Reach::None), "a");
        assert_eq!(planned("M a", Reach::None), "M");
        assert_eq!(planned("-a -b", Reach::None), "");
        assert_eq!(planned("-a -b", Reach::Tasks), "");
        assert_eq!(planned("-a -b", Reach::All), "a");
        assert_eq!(planned("-C -b", Reach::None), "");
        assert_eq!(planned("-C -b", Reach::Tasks), "C");
    }
}
