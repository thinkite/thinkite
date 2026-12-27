//! Answers a question about the conversation without leaving a trace in it.

use std::sync::Arc;

use opencode_ai::AiErrorReason;
use serde::Serialize;
use tokio::time::sleep;

use super::send::Extras;
use super::{End, Engine, instructions, request, step};
use crate::error::{Error, Result};
use crate::model::failure::{Patience, problem};
use crate::session::message::Message;
use crate::session::{Change, Tokens};

#[derive(Debug, Serialize)]
pub struct Generated {
    pub(super) text: String,
    tokens: Tokens,
    cost: f64,
}

/// Why there is no answer.
pub(super) enum Trouble {
    /// The model cannot read all of the conversation at once.
    TooLong(Error),
    Other(Error),
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Self {
        Self::Other(error)
    }
}

impl Trouble {
    pub fn error(self) -> Error {
        let (Self::TooLong(error) | Self::Other(error)) = self;
        error
    }
}

fn unavailable(message: String) -> Error {
    Error::Unavailable { message, service: "session generation" }
}

impl Engine {
    pub async fn generate(self: &Arc<Self>, session: &str, prompt: String, extras: Extras) -> Result<Generated> {
        self.ask(session, prompt, extras).await.map_err(Trouble::error)
    }

    pub(super) async fn ask(
        self: &Arc<Self>,
        session: &str,
        prompt: String,
        extras: Extras,
    ) -> Result<Generated, Trouble> {
        let log = self.log(session).await?;
        let user = self.compose(&log, prompt, None, extras).await?;
        // The model cannot open the file with a tool here.
        if let Some(file) = user.files.iter().find(|file| !file.is_readable()) {
            let name = file.name.as_deref().unwrap_or("this attachment");
            let message = format!("Cannot include {name} in a one-shot answer ({}).", file.mime);
            return Err(Error::Field { message, field: "files" }.into());
        }
        let failed = |end: End| match end {
            End::Failed(problem) => unavailable(problem.message),
            End::Interrupted => unavailable("The server stops".to_owned()),
        };
        let turn = self.turn(&log, &self.shutdown).await.map_err(failed)?;
        let model = step::model(&turn).map_err(failed)?;
        let (parts, id) = (instructions::read(&turn).await?, log.session.clone());
        let read = move |db: &_| instructions::preview(db, &id, &parts);
        let (system, update, mut history) = self.db.read(read).await?;
        history.extend(update.map(|text| (String::new(), Message::System { text })));
        history.push((String::new(), Message::User(Box::new(user))));
        let mut request = request::build(&turn, &model, &self.definitions(&turn, &model), &system, &history, false);
        request.max_tokens = None;

        let mut patience = Patience::default();
        let response = loop {
            let error = match self.client.generate(request.clone()).await {
                Ok(response) => break response,
                Err(error) => error,
            };
            let Some(wait) = patience.wait(&error, false) else {
                let refused = unavailable(problem(&error).message);
                return Err(match error.reason() {
                    AiErrorReason::ContextOverflow => Trouble::TooLong(refused),
                    _ => refused.into(),
                });
            };
            tokio::select! {
                () = sleep(wait) => {}
                () = self.shutdown.cancelled() => return Err(failed(End::Interrupted).into()),
            }
        };
        let (tokens, cost) = model.bill(response.usage.as_ref());
        log.tell(Change::UsageRecorded { source: "generate", cost, tokens: tokens.clone() }).await?;
        Ok(Generated { text: response.message.text(), tokens, cost })
    }
}
