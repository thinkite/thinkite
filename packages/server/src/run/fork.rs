//! Starts a new session from the conversation of another one.

use std::sync::Arc;

use serde_json::json;

use super::Engine;
use crate::error::Result;
use crate::id;
use crate::session::change::record;
use crate::session::inbox::{Delivery, Item};
use crate::session::instruction::{self, State};
use crate::session::{self, Change, Session};

const NOTICE: &str = include_str!("text/fork.txt");

impl Engine {
    /// Copies the conversation before the message `before`, or all of it.
    pub async fn fork(self: &Arc<Self>, parent: &str, before: Option<String>) -> Result<Session> {
        let log = self.log(parent).await?;
        let copy = move |write: &mut crate::db::Write| {
            let id = id::descending("ses");
            let parent = log.session.to_string();
            let forked = Change::Forked {
                boundary: session::boundary(write, &parent, before)?,
                instructions: State::load(write, &parent)?.map(|state| state.current),
                entries: instruction::entries(write, &parent)?,
                parent,
            };
            record(write, &id, None, forked)?;
            // The model reads it with the first message.
            let payload = json!({"text": NOTICE.trim_end(), "description": "Fork notice"});
            let item = Item { kind: "synthetic".to_owned(), payload, delivery: Delivery::Steer };
            let notice = Change::Enqueued { id: format!("msg_fork_notice_{id}"), item };
            record(write, &id, Some(log.location.clone()), notice)?;
            session::get(write, &id)
        };
        self.db.write(copy).await
    }
}
