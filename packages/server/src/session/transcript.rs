//! What events do to the lines of the conversation.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use super::Model;
use super::change::StepEnd;
use super::message::{
    self, Assistant, AssistantTimes, Content, Native, Part, PartTimes, Problem, Retry, Snapshots, ToolPart, ToolState,
};
use crate::error::Result;

/// The event that is being stored, and the line it may become.
#[derive(Clone)]
pub struct Line<'a> {
    pub session: &'a str,
    pub id: String,
    pub seq: i64,
    pub now: i64,
}

type Success = (Vec<Content>, Option<Native>);
type Failure = (Problem, Option<Vec<Content>>, Option<Native>);

impl Line<'_> {
    /// Adds a line with these fields and the time. Fields that are null are left out.
    pub fn add(&self, db: &Connection, kind: &str, mut data: Value) -> Result<()> {
        if let Some(fields) = data.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
            fields.shift_insert(0, "time".to_owned(), json!({"created": self.now}));
        }
        message::add(db, self.session, &self.id, kind, self.seq, self.now, &data)
    }

    /// Changes the answer `id`, if there is one.
    pub fn answer(&self, db: &Connection, id: &str, change: impl FnOnce(&mut Assistant)) -> Result<()> {
        if let Some(mut answer) = message::assistant(db, id)? {
            change(&mut answer);
            message::update_assistant(db, id, &answer, self.now)?;
        }
        Ok(())
    }

    /// A new answer, or another try at the same one.
    pub fn step_started(
        &self,
        db: &Connection,
        id: String,
        agent: String,
        (model, account): (Model, Option<String>),
        start: Option<String>,
        started: i64,
    ) -> Result<()> {
        if let Some(answer) = message::assistant(db, &id)? {
            let time = AssistantTimes { created: started, ..AssistantTimes::default() };
            let snapshot = match start {
                Some(start) => Some(Snapshots { start: Some(start), ..answer.snapshot.unwrap_or_default() }),
                None => answer.snapshot,
            };
            let again = Assistant {
                time,
                agent,
                model,
                account,
                snapshot,
                finish: None,
                raw_finish: None,
                error: None,
                retry: None,
                native: None,
                ..answer
            };
            return message::update_assistant(db, &id, &again, self.now);
        }
        if let Some((last, mut answer)) = message::latest_assistant(db, self.session)?
            && (answer.time.completed.is_none() || answer.retry.is_some())
        {
            answer.retry = None;
            answer.time.completed.get_or_insert(self.now);
            message::update_assistant(db, &last, &answer, self.now)?;
        }
        let answer = Assistant {
            time: AssistantTimes { created: started, ..AssistantTimes::default() },
            agent,
            model,
            account,
            content: vec![],
            snapshot: start.map(|start| Snapshots { start: Some(start), ..Snapshots::default() }),
            finish: None,
            raw_finish: None,
            cost: None,
            tokens: None,
            error: None,
            retry: None,
            native: None,
            metadata: None,
        };
        message::add(db, self.session, &id, "assistant", self.seq, started, &serde_json::to_value(answer)?)
    }

    /// The step is over. One that is over already stays as it is.
    pub fn step_ended(&self, db: &Connection, end: StepEnd) -> Result<()> {
        let id = end.message;
        self.answer(db, &id, |answer| {
            if answer.time.completed.is_some() {
                return;
            }
            answer.time.completed = Some(self.now);
            answer.finish = Some(end.finish.unwrap_or_else(|| "error".to_owned()));
            answer.raw_finish = end.raw_finish;
            answer.native = end.native;
            answer.retry = None;
            answer.error = end.error;
            if end.cost.is_some() && end.tokens.is_some() {
                (answer.cost, answer.tokens) = (end.cost, end.tokens);
            }
            if end.snapshot.is_some() || end.files.is_some() {
                let start = answer.snapshot.take().and_then(|snapshot| snapshot.start);
                answer.snapshot = Some(Snapshots { start, end: end.snapshot, files: end.files });
            }
        })
    }

    pub fn retry(&self, db: &Connection, id: &str, attempt: u32, at: i64, error: Problem) -> Result<()> {
        self.answer(db, id, |answer| answer.retry = Some(Retry { attempt, at, error }))
    }

    /// Nobody will try the last answer again.
    pub fn forget_retry(&self, db: &Connection) -> Result<()> {
        match message::latest_assistant(db, self.session)? {
            Some((id, mut answer)) if answer.retry.is_some() => {
                answer.retry = None;
                message::update_assistant(db, &id, &answer, self.now)
            }
            _ => Ok(()),
        }
    }

    /// Closes an answer that was cut off.
    pub fn settle_answer(&self, db: &Connection, error: Option<&Problem>) -> Result<()> {
        let Some((id, mut answer)) = message::latest_assistant(db, self.session)? else { return Ok(()) };
        if answer.time.completed.is_some() {
            return self.forget_retry(db);
        }
        answer.retry = None;
        answer.time.completed = Some(self.now);
        answer.finish.get_or_insert_with(|| "error".to_owned());
        answer.error.get_or_insert_with(|| error.cloned().unwrap_or_else(|| Problem::aborted("Step interrupted")));
        message::update_assistant(db, &id, &answer, self.now)
    }

    pub fn text_started(&self, db: &Connection, answer: &str) -> Result<()> {
        self.add_part(db, answer, &Part::Text { text: String::new(), native: None })
    }

    pub fn text_ended(&self, db: &Connection, answer: &str, text: String, native: Option<Native>) -> Result<()> {
        self.part(db, answer, "text", None, |part| *part = Part::Text { text, native })
    }

    pub fn reasoning_started(&self, db: &Connection, answer: &str, native: Option<Native>) -> Result<()> {
        let time = PartTimes { created: self.now, ..PartTimes::default() };
        self.add_part(db, answer, &Part::Reasoning { text: String::new(), native, time })
    }

    pub fn reasoning_ended(&self, db: &Connection, answer: &str, full: String, new: Option<Native>) -> Result<()> {
        self.part(db, answer, "reasoning", None, |part| {
            if let Part::Reasoning { text, native, time } = part {
                *text = full;
                time.completed = Some(self.now);
                if new.is_some() {
                    *native = new;
                }
            }
        })
    }

    pub fn input_started(&self, db: &Connection, answer: &str, id: String, name: String) -> Result<()> {
        let time = PartTimes { created: self.now, ..PartTimes::default() };
        let state = ToolState::Streaming { input: String::new() };
        self.add_part(
            db,
            answer,
            &Part::Tool(Box::new(ToolPart { id, name, executed: None, native: None, time, state })),
        )
    }

    pub fn input_ended(&self, db: &Connection, answer: &str, call: &str, text: String) -> Result<()> {
        self.tool(db, answer, call, |tool| {
            if let ToolState::Streaming { input } = &mut tool.state {
                *input = text;
            }
        })
    }

    pub fn called(
        &self,
        db: &Connection,
        answer: &str,
        call: &str,
        input: Value,
        executed: bool,
        native: Option<Native>,
    ) -> Result<()> {
        self.tool(db, answer, call, |tool| {
            tool.executed = Some(executed);
            tool.native = native;
            tool.time.ran = Some(self.now);
            tool.state = ToolState::Running { input, metadata: Native::new() };
        })
    }

    /// The tool gave its result or failed. A result that comes too late does not count.
    pub fn settled(
        &self,
        db: &Connection,
        answer: &str,
        call: &str,
        executed: bool,
        native: Option<Native>,
        result: Result<Success, Failure>,
    ) -> Result<()> {
        self.tool(db, answer, call, |tool| {
            let input = match (&mut tool.state, &result) {
                (ToolState::Running { input, .. }, _) => input.take(),
                (ToolState::Streaming { .. }, Err(_)) => json!({}),
                _ => return,
            };
            tool.executed = Some(executed || tool.executed == Some(true));
            if let Some(native) = native {
                tool.native.get_or_insert_default().extend(native);
            }
            tool.time.completed = Some(self.now);
            tool.state = match result {
                Ok((content, metadata)) => ToolState::Completed { input, content, metadata },
                Err((error, content, metadata)) => ToolState::Error { input, error, content, metadata },
            };
        })
    }

    pub fn command_started(&self, db: &Connection, shell: &Value) -> Result<()> {
        self.add(
            db,
            "shell",
            json!({
                "metadata": {"background": true},
                "shellID": shell["id"],
                "command": shell["command"],
                "status": shell["status"],
            }),
        )
    }

    pub fn command_ended(&self, db: &Connection, shell: &Value, output: Value) -> Result<()> {
        let mut changes = json!({"time": {"completed": self.now}, "status": shell["status"], "output": output});
        if !shell["exit"].is_null() {
            changes["exit"] = shell["exit"].clone();
        }
        db.execute(
            "UPDATE session_message SET data = json_patch(data, ?3), time_updated = ?4
             WHERE session_id = ?1 AND type = 'shell' AND data ->> '$.shellID' = ?2",
            params![self.session, shell["id"].as_str(), changes, self.now],
        )?;
        Ok(())
    }

    /// The model starts to summarise the conversation.
    pub fn compaction_started(&self, db: &Connection, reason: &str) -> Result<()> {
        self.add(db, "compaction", json!({"status": "running", "reason": reason, "summary": ""}))
    }

    /// The summary is there, or it failed. `data` is everything there is to say about it.
    pub fn compaction_ended(&self, db: &Connection, mut data: Value) -> Result<()> {
        let running: Option<(String, Value)> = db
            .prepare_cached(
                "SELECT id, data FROM session_message WHERE session_id = ?1 AND type = 'compaction'
                 AND data ->> '$.status' = 'running' ORDER BY seq DESC LIMIT 1",
            )?
            .query_row([self.session], |row| row.try_into())
            .optional()?;
        let Some((id, running)) = running else { return self.add(db, "compaction", data) };
        if let Some(fields) = data.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
            fields.shift_insert(0, "time".to_owned(), running["time"].clone());
        }
        db.execute(
            "UPDATE session_message SET data = ?2, time_updated = ?3 WHERE id = ?1",
            params![id, data, self.now],
        )?;
        Ok(())
    }

    fn add_part(&self, db: &Connection, answer: &str, part: &Part) -> Result<()> {
        message::add_part(db, self.session, answer, part, self.now)
    }

    fn part(
        &self,
        db: &Connection,
        answer: &str,
        kind: &str,
        call: Option<&str>,
        change: impl FnOnce(&mut Part),
    ) -> Result<()> {
        if let Some((ordinal, mut part)) = message::part(db, answer, kind, call)? {
            change(&mut part);
            message::update_part(db, answer, ordinal, &part, self.now)?;
        }
        Ok(())
    }

    fn tool(&self, db: &Connection, answer: &str, call: &str, change: impl FnOnce(&mut ToolPart)) -> Result<()> {
        self.part(db, answer, "tool", Some(call), |part| {
            if let Part::Tool(tool) = part {
                change(tool);
            }
        })
    }
}
