//! How much was done with the agent in some time: for `opencode stats`.

use std::collections::{BTreeMap, HashSet};

use indexmap::IndexMap;
use jiff::Timestamp;
use jiff::civil::Date;
use jiff::tz::TimeZone;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use serde_with::skip_serializing_none;

use super::{Cache, Model, Tokens};
use crate::error::Result;

/// How much to tell about tools.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename = r#""none" | "summary" | "detail""#, rename_all = "lowercase")]
pub enum Tools {
    None,
    Summary,
    Detail,
}

/// From when until when, in milliseconds, and in which project.
pub struct Range {
    /// By default the first message there is.
    pub from: Option<i64>,
    pub to: i64,
    pub project: Option<String>,
}

impl Tokens {
    fn add(&mut self, more: &Self) {
        self.input += more.input;
        self.output += more.output;
        self.reasoning += more.reasoning;
        self.cache.read += more.cache.read;
        self.cache.write += more.cache.write;
    }

    fn total(&self) -> i64 {
        self.input + self.output + self.reasoning + self.cache.read + self.cache.write
    }
}

#[derive(Default, Serialize)]
struct Calls {
    calls: u64,
    succeeded: u64,
    failed: u64,
    unfinished: u64,
}

impl Calls {
    fn count(&mut self, status: Option<&str>) {
        self.calls += 1;
        match status {
            Some("completed") => self.succeeded += 1,
            Some("error") => self.failed += 1,
            _ => self.unfinished += 1,
        }
    }
}

#[derive(Serialize)]
struct ModelUse {
    model: Model,
    steps: u64,
    tokens: Tokens,
    cost: f64,
}

#[skip_serializing_none]
#[derive(Serialize)]
struct ToolUse {
    name: String,
    #[serde(flatten)]
    calls: Calls,
    /// How long half of the calls took at most.
    #[serde(rename = "durationP50")]
    duration: Option<f64>,
}

/// Messages that were copied into a session count only where they were written.
const WITHIN: &str = "message.time_created >= ?1 AND message.time_created < ?2
    AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)
    AND (?3 IS NULL OR session.project_id = ?3)";

pub fn collect(db: &Connection, range: &Range, zone: &TimeZone, wanted: Tools) -> Result<Value> {
    let (to, project) = (range.to, range.project.as_deref());
    let first = || {
        let query = format!(
            "SELECT min(message.time_created) FROM session_message message
             JOIN session_v2 session ON session.id = message.session_id
             WHERE message.type IN ('user', 'assistant') AND {WITHIN}"
        );
        db.query_row(&query, params![i64::MIN, to, project], |row| row.get::<_, Option<i64>>(0))
    };
    let from = match range.from {
        Some(from) => from,
        None => first()?.unwrap_or(to),
    };

    let (mut sessions, mut subagents) = (HashSet::new(), HashSet::new());
    let (mut prompts, mut steps, mut tokens, mut cost) = (0_u64, 0_u64, Tokens::default(), 0.0);
    let mut days: BTreeMap<Date, u64> = BTreeMap::new();
    let mut models: IndexMap<(String, String, Option<String>), ModelUse> = IndexMap::new();
    let query = format!(
        "SELECT message.session_id, session.parent_id IS NOT NULL, message.type, message.time_created,
             data ->> '$.model.providerID', data ->> '$.model.id', data ->> '$.model.variant',
             data ->> '$.tokens.input', data ->> '$.tokens.output', data ->> '$.tokens.reasoning',
             data ->> '$.tokens.cache.read', data ->> '$.tokens.cache.write', data ->> '$.cost'
         FROM session_message message JOIN session_v2 session ON session.id = message.session_id
         WHERE message.type IN ('user', 'assistant') AND {WITHIN}"
    );
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params![from, to, project])?;
    while let Some(row) = rows.next()? {
        let is_subagent: bool = row.get(1)?;
        if is_subagent { &mut subagents } else { &mut sessions }.insert(row.get::<_, String>(0)?);
        if row.get_ref(2)?.as_str().is_ok_and(|kind| kind == "user") {
            prompts += u64::from(!is_subagent);
            continue;
        }
        // Conversations of opencode 1 may have numbers below zero.
        let count = |column| row.get::<_, Option<f64>>(column).map(|count| count.unwrap_or(0.0).max(0.0) as i64);
        let cache = Cache { read: count(10)?, write: count(11)? };
        let used = Tokens { input: count(7)?, output: count(8)?, reasoning: count(9)?, cache };
        let paid = row.get::<_, Option<f64>>(12)?.unwrap_or(0.0);
        steps += 1;
        tokens.add(&used);
        cost += paid;
        if let Ok(time) = Timestamp::from_millisecond(row.get(3)?) {
            *days.entry(zone.to_datetime(time).date()).or_default() += 1;
        }
        let filled = |column| row.get::<_, Option<String>>(column).map(|text| text.filter(|text| !text.is_empty()));
        let (Some(provider), Some(id), variant) = (filled(4)?, filled(5)?, filled(6)?) else { continue };
        let model = models.entry((provider.clone(), id.clone(), variant.clone())).or_insert_with(|| ModelUse {
            model: Model { id, provider, variant },
            steps: 0,
            tokens: Tokens::default(),
            cost: 0.0,
        });
        model.steps += 1;
        model.tokens.add(&used);
        model.cost += paid;
    }
    let mut models: Vec<_> = models.into_values().collect();
    models.sort_by_key(|model| std::cmp::Reverse(model.tokens.total()));
    let activity: Vec<_> = days.iter().map(|(day, steps)| json!({"date": day.to_string(), "steps": steps})).collect();
    Ok(json!({
        "range": {"from": from, "to": to},
        "sessions": sessions.len(),
        "subagents": subagents.len(),
        "prompts": prompts,
        "steps": steps,
        "tokens": tokens,
        "cost": cost,
        "tools": tools(db, from, to, project, wanted)?,
        "activeDays": days.len(),
        "streak": longest_streak(days.keys()),
        "activity": activity,
        "models": models,
    }))
}

fn tools(db: &Connection, from: i64, to: i64, project: Option<&str>, wanted: Tools) -> Result<Value> {
    if wanted == Tools::None {
        return Ok(json!({"mode": "none"}));
    }
    // Imported answers keep their parts themselves.
    let query = format!(
        "WITH parts AS (
             SELECT part.data AS part FROM session_part part JOIN session_message message ON message.id = part.message_id
             JOIN session_v2 session ON session.id = message.session_id
             WHERE message.type = 'assistant' AND part.type = 'tool' AND {WITHIN}
             UNION ALL
             SELECT within.value FROM session_message message JOIN session_v2 session ON session.id = message.session_id,
                 json_each(message.data, '$.content') within
             WHERE message.type = 'assistant' AND within.value ->> '$.type' = 'tool' AND {WITHIN}
         )
         SELECT part ->> '$.name', part ->> '$.state.status', (part ->> '$.time.completed')
             - COALESCE(part ->> '$.time.ran', part ->> '$.time.created') FROM parts"
    );
    let (mut totals, mut tools) = (Calls::default(), IndexMap::<String, (Calls, Vec<f64>)>::new());
    let mut statement = db.prepare(&query)?;
    let mut rows = statement.query(params![from, to, project])?;
    while let Some(row) = rows.next()? {
        let status: Option<String> = row.get(1)?;
        totals.count(status.as_deref());
        let name: Option<String> = row.get(0)?;
        let Some(name) = name.filter(|name| wanted == Tools::Detail && !name.is_empty()) else { continue };
        let (calls, durations) = tools.entry(name).or_default();
        calls.count(status.as_deref());
        durations.extend(row.get::<_, Option<f64>>(2)?);
    }
    if wanted == Tools::Summary {
        return Ok(json!({"mode": "summary", "totals": totals}));
    }
    let mut usage: Vec<_> = tools
        .into_iter()
        .map(|(name, (calls, durations))| ToolUse { name, calls, duration: median(durations) })
        .collect();
    usage.sort_by_key(|tool| std::cmp::Reverse(tool.calls.calls));
    Ok(json!({"mode": "detail", "totals": totals, "usage": usage}))
}

/// The most days in a row on which something was done.
fn longest_streak<'a>(days: impl Iterator<Item = &'a Date>) -> u64 {
    let (mut longest, mut current, mut expected) = (0, 0, None);
    for day in days {
        current = if expected == Some(*day) { current + 1 } else { 1 };
        longest = longest.max(current);
        expected = day.tomorrow().ok();
    }
    longest
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    let middle = values.len() / 2;
    let upper = *values.get(middle)?;
    Some(if values.len().is_multiple_of(2) { f64::midpoint(values[middle - 1], upper) } else { upper })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_sums() {
        let day = |month, day| Date::constant(2026, month, day);
        assert_eq!(longest_streak([].iter()), 0);
        assert_eq!(longest_streak([day(2, 3), day(2, 4), day(2, 6), day(2, 27), day(2, 28), day(3, 1)].iter()), 3);
        assert_eq!(median(vec![]), None);
        assert_eq!(median(vec![5.0, 1.0, 3.0]), Some(3.0));
        assert_eq!(median(vec![4.0, 1.0]), Some(2.5));
    }
}
