//! Lets the agent ask the user.

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Call, Failure, Output, Tool, fields};
use crate::form::{Choice, Field, Kind, New, Settled};
use crate::permission::Wish;
use crate::session::message::Problem;

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    questions: Vec<One>,
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct One {
    question: String,
    header: String,
    options: Vec<Suggestion>,
    multiple: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Suggestion {
    label: String,
    description: String,
}

impl From<&Suggestion> for Choice {
    fn from(suggestion: &Suggestion) -> Self {
        Self {
            value: suggestion.label.clone(),
            label: suggestion.label.clone(),
            description: Some(suggestion.description.clone()),
        }
    }
}

fn key(index: usize) -> String {
    format!("q{index}")
}

pub struct Question;

#[async_trait]
impl Tool for Question {
    fn name(&self) -> &'static str {
        "question"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { questions } = call.arguments(self.name(), input)?;
        let wish = Wish { action: "question", resources: vec!["*".to_owned()], ..Wish::default() };
        call.ask(wish).await?;
        let field = |(index, one): (usize, &One)| Field {
            title: Some(one.header.clone()),
            description: Some(one.question.clone()),
            options: Some(one.options.iter().map(Choice::from).collect()),
            custom: Some(true),
            ..Field::new(key(index), if one.multiple == Some(true) { Kind::Multiselect } else { Kind::String })
        };
        let form = New {
            id: None,
            title: "Questions".to_owned(),
            metadata: Some(fields(json!({"kind": "question", "tool": {"messageID": call.message, "id": call.id}}))),
            fields: questions.iter().enumerate().map(field).collect(),
        };
        let log = &call.turn.log;
        let answer = match call.turn.engine.forms.ask(&log.session, log.location.clone(), form).await? {
            Settled::Answer(answer) => answer,
            // A word to the agent: it goes on with that.
            Settled::Dismissed(Some(message)) => return Err(Failure::new(message)),
            Settled::Dismissed(None) => {
                let error = Problem::aborted("The user dismissed this question");
                return Err(Failure { declined: true, ..error.into() });
            }
        };
        let chosen = |index| match answer.get(&key(index)) {
            None => vec![],
            Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            Some(value) => vec![value.as_str().map_or_else(|| value.to_string(), str::to_owned)],
        };
        let answers: Vec<Vec<String>> = (0..questions.len()).map(chosen).collect();
        let told = questions.iter().zip(&answers).map(|(one, answers)| {
            let answer = if answers.is_empty() { "Unanswered".to_owned() } else { answers.join(", ") };
            format!("\"{}\"=\"{answer}\"", one.question)
        });
        let told = told.collect::<Vec<_>>().join(", ");
        let text =
            format!("User has answered your questions: {told}. You can now continue with the user's answers in mind.");
        let answers = json!(answers);
        let output = Output { whole: true, ..Output::text(text) }.with("answers", answers.clone());
        Ok(output.giving(call, || json!({"answers": answers})))
    }
}
