//! What is known of an answer before it is stored: the text that is still being written, and how far its tools are.
//! Whoever opens a session in the middle of an answer sees it.
//!
//! It lives in a temporary table (`db/live.sql`), which SQLite keeps in memory. That way it changes in the same
//! transaction as the event that tells of it, and a client that adds the events that follow misses nothing and gets
//! nothing twice.

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use super::change::Change;
use crate::error::Result;

/// Follows an event.
pub(super) fn follow(db: &Connection, change: &Change) -> Result<()> {
    let set = "INSERT OR REPLACE INTO live VALUES (?1, ?2, ?3)";
    let forget = |message: &str, call: &str| {
        db.prepare_cached("DELETE FROM live WHERE message = ?1 AND call = ?2")?.execute([message, call])
    };
    match change {
        Change::TextStarted { message, .. } => db.prepare_cached(set)?.execute([message, "", ""])?,
        Change::TextDelta { message, delta, .. } => db
            .prepare_cached("UPDATE live SET data = data || ?2 WHERE message = ?1 AND call = ''")?
            .execute([message, delta])?,
        Change::TextEnded { message, .. } => forget(message, "")?,
        Change::ToolProgress { message, id, metadata } => {
            db.prepare_cached(set)?.execute(params![message, id, serde_json::to_string(metadata)?])?
        }
        Change::ToolSucceeded { message, id, .. } | Change::ToolFailed { message, id, .. } => forget(message, id)?,
        Change::StepEnded(end) | Change::StepFailed(end) => {
            db.prepare_cached("DELETE FROM live WHERE message = ?1")?.execute([&end.message])?
        }
        _ => 0,
    };
    Ok(())
}

/// Completes a message for a client.
pub(super) fn complete(db: &Connection, message: &mut Value) -> Result<()> {
    let Some(id) = message["id"].as_str().filter(|_| message["type"] == "assistant") else { return Ok(()) };
    let mut statement = db.prepare_cached("SELECT call, data FROM live WHERE message = ?1")?;
    let rows = statement.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let known = rows.collect::<Result<Vec<(String, String)>, _>>()?;
    let Some(parts) = message["content"].as_array_mut() else { return Ok(()) };
    for (call, data) in known {
        if call.is_empty() {
            if let Some(part) = parts.iter_mut().rfind(|part| part["type"] == "text") {
                part["text"] = data.into();
            }
            continue;
        }
        let is_it = |part: &&mut Value| part["type"] == "tool" && part["id"] == *call;
        let Some(part) = parts.iter_mut().find(is_it).filter(|part| part["state"]["status"] == "running") else {
            continue;
        };
        let news: Map<String, Value> = serde_json::from_str(&data)?;
        match &mut part["state"]["metadata"] {
            Value::Object(metadata) => metadata.extend(news),
            metadata => *metadata = news.into(),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn an_answer_that_is_not_done() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../db/live.sql")).unwrap();
        let (message, id) = ("m".to_owned(), "c".to_owned());
        let delta = |delta: &str| Change::TextDelta { message: message.clone(), ordinal: 1, delta: delta.to_owned() };
        let stored = json!({"id": "m", "type": "assistant", "content": [
            {"type": "text", "text": "done"},
            {"type": "tool", "id": "c", "state": {"status": "running", "metadata": {"a": 1}}},
            {"type": "text", "text": ""},
        ]});
        let shown = || {
            let mut shown = stored.clone();
            complete(&db, &mut shown).unwrap();
            shown["content"].clone()
        };

        follow(&db, &Change::TextStarted { message: message.clone(), ordinal: 1 }).unwrap();
        follow(&db, &delta("one ")).unwrap();
        follow(&db, &delta("two")).unwrap();
        let metadata = Map::from_iter([("b".to_owned(), json!(2))]);
        follow(&db, &Change::ToolProgress { message: message.clone(), id, metadata }).unwrap();
        let content = shown();
        assert_eq!((&content[0]["text"], &content[2]["text"]), (&json!("done"), &json!("one two")));
        assert_eq!(content[1]["state"]["metadata"], json!({"a": 1, "b": 2}));

        let ended =
            Change::TextEnded { message: message.clone(), ordinal: 1, text: "one two".to_owned(), native: None };
        follow(&db, &ended).unwrap();
        assert_eq!(shown()[2]["text"], "");
        let error = super::super::message::Problem::aborted("x");
        let end = super::super::change::StepEnd { message, error: Some(error), ..Default::default() };
        follow(&db, &Change::StepFailed(Box::new(end))).unwrap();
        assert_eq!(shown(), stored["content"]);
    }
}
