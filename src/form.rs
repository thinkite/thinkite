//! Forms the user fills in: questions of the agent, and what apps want to know.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveDate};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use serde_with::skip_serializing_none;
use tokio::sync::oneshot;

use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::id;
use crate::project::Location;

/// The owner of a form if nobody knows which session it belongs to.
pub const EVERYBODY: &str = "global";

/// How long a form can still be looked up when it is done.
const KEPT: Duration = Duration::from_secs(10 * 60);

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Form {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session: String,
    pub title: String,
    metadata: Option<Map<String, Value>>,
    fields: Vec<Field>,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct New {
    pub id: Option<String>,
    pub title: String,
    pub metadata: Option<Map<String, Value>>,
    pub fields: Vec<Field>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    String,
    Number,
    Integer,
    Boolean,
    Multiselect,
    /// Something to do on another page, which the user only confirms.
    External,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "object", rename_all = "camelCase")]
pub struct Field {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub title: Option<String>,
    pub description: Option<String>,
    pub required: Option<bool>,
    pub hidden: Option<bool>,
    pub when: Option<Vec<When>>,
    pub format: Option<Format>,
    pub min_length: Option<usize>,
    pub max_length: Option<usize>,
    pub pattern: Option<String>,
    pub placeholder: Option<String>,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
    pub min_items: Option<usize>,
    pub max_items: Option<usize>,
    pub default: Option<Value>,
    pub options: Option<Vec<Choice>>,
    /// Whether another answer than the options is fine.
    pub custom: Option<bool>,
    pub url: Option<String>,
}

impl Field {
    pub fn new(key: String, kind: Kind) -> Self {
        Self {
            key,
            kind,
            title: None,
            description: None,
            required: None,
            hidden: None,
            when: None,
            format: None,
            min_length: None,
            max_length: None,
            pattern: None,
            placeholder: None,
            minimum: None,
            maximum: None,
            min_items: None,
            max_items: None,
            default: None,
            options: None,
            custom: None,
            url: None,
        }
    }
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "object")]
pub struct Choice {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

/// The field only counts if an earlier one has, or has not, this value.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "object")]
pub struct When {
    key: String,
    op: Compare,
    value: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Compare {
    Eq,
    Neq,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Format {
    Email,
    Uri,
    Date,
    DateTime,
}

pub type Answer = Map<String, Value>;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum State {
    Pending,
    Answered {
        answer: Answer,
    },
    Cancelled {
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

/// What became of a question.
#[derive(Debug, Clone)]
pub enum Settled {
    Answer(Answer),
    /// The user does not answer, maybe with a word to the agent instead.
    Dismissed(Option<String>),
}

impl Settled {
    pub fn answer(self) -> Option<Answer> {
        match self {
            Self::Answer(answer) => Some(answer),
            Self::Dismissed(_) => None,
        }
    }
}

struct Entry {
    form: Form,
    location: Location,
    state: State,
    done: Option<Instant>,
    waits: Option<oneshot::Sender<Settled>>,
}

pub struct Forms {
    bus: Bus,
    entries: Mutex<Vec<Entry>>,
}

impl Forms {
    pub fn new(bus: Bus) -> Self {
        Self { bus, entries: Mutex::default() }
    }

    pub fn create(&self, session: &str, location: Location, new: New) -> Result<Form> {
        self.add(session, location, new, None)
    }

    /// Shows a form and waits for the answer. Dropping the future takes it back.
    pub async fn ask(&self, session: &str, location: Location, new: New) -> Result<Settled> {
        struct TakenBack<'a>(&'a Forms, String);
        impl Drop for TakenBack<'_> {
            fn drop(&mut self) {
                let _ = self.0.settle(&self.1, Settled::Dismissed(None));
            }
        }
        let (sender, answered) = oneshot::channel();
        let form = self.add(session, location, new, Some(sender))?;
        let _taken_back = TakenBack(self, form.id);
        Ok(answered.await.unwrap_or(Settled::Dismissed(None)))
    }

    fn add(
        &self,
        session: &str,
        location: Location,
        new: New,
        waits: Option<oneshot::Sender<Settled>>,
    ) -> Result<Form> {
        check_fields(&new.fields).map_err(Error::Refused)?;
        let id = new.id.unwrap_or_else(|| id::ascending("frm"));
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|entry| entry.done.is_none_or(|done| done.elapsed() < KEPT));
        if entries.iter().any(|entry| entry.form.id == id) {
            return Err(Error::Conflict { message: format!("Form already exists: {id}"), resource: id });
        }
        let form =
            Form { id, session: session.to_owned(), title: new.title, metadata: new.metadata, fields: new.fields };
        self.bus.publish(Event::new("form.created", json!({"form": form})).at(location.clone()));
        entries.push(Entry { form: form.clone(), location, state: State::Pending, done: None, waits });
        Ok(form)
    }

    /// The forms that wait for an answer, of one session or in one folder.
    pub fn list(&self, session: Option<&str>, location: Option<&Location>) -> Vec<Form> {
        let entries = self.entries.lock().unwrap();
        let wanted = |entry: &&Entry| {
            matches!(entry.state, State::Pending)
                && session.is_none_or(|session| entry.form.session == session)
                && location.is_none_or(|location| entry.location == *location)
        };
        entries.iter().filter(wanted).map(|entry| entry.form.clone()).collect()
    }

    /// A form and what became of it.
    pub fn find(&self, session: &str, id: &str) -> Result<Value> {
        let entries = self.entries.lock().unwrap();
        let entry = entries.iter().find(|entry| entry.form.id == id && entry.form.session == session);
        let entry = entry.ok_or_else(|| Error::FormNotFound(id.to_owned()))?;
        let mut shown = serde_json::to_value(&entry.form)?;
        shown["state"] = serde_json::to_value(&entry.state)?;
        Ok(shown)
    }

    /// Answers a form, or dismisses it.
    pub fn reply(&self, session: &str, id: &str, reply: Settled) -> Result<()> {
        self.find(session, id)?;
        self.settle(id, reply)
    }

    pub fn dismiss_all(&self, session: &str) {
        for form in self.list(Some(session), None) {
            let _ = self.settle(&form.id, Settled::Dismissed(None));
        }
    }

    fn settle(&self, id: &str, reply: Settled) -> Result<()> {
        let mut entries = self.entries.lock().unwrap();
        let entry = entries.iter_mut().find(|entry| entry.form.id == id);
        let entry = entry.ok_or_else(|| Error::FormNotFound(id.to_owned()))?;
        if !matches!(entry.state, State::Pending) {
            return Err(Error::FormSettled(id.to_owned()));
        }
        let session = &entry.form.session;
        let event = match &reply {
            Settled::Answer(answer) => {
                check_answer(&entry.form.fields, answer)
                    .map_err(|message| Error::FormAnswer { id: id.to_owned(), message })?;
                Event::new("form.replied", json!({"id": id, "sessionID": session, "answer": answer}))
            }
            Settled::Dismissed(_) => Event::new("form.cancelled", json!({"id": id, "sessionID": session})),
        };
        self.bus.publish(event.at(entry.location.clone()));
        entry.done = Some(Instant::now());
        entry.state = match reply.clone() {
            Settled::Answer(answer) => State::Answered { answer },
            Settled::Dismissed(message) => State::Cancelled { message },
        };
        if let Some(waits) = entry.waits.take() {
            let _ = waits.send(reply);
        }
        Ok(())
    }
}

fn check_fields(fields: &[Field]) -> Result<(), String> {
    if fields.is_empty() {
        return Err("Form must have at least one field".to_owned());
    }
    for (index, field) in fields.iter().enumerate() {
        let (key, earlier) = (&field.key, &fields[..index]);
        if earlier.iter().any(|other| other.key == *key) {
            return Err(format!("Duplicate form field key: {key}"));
        }
        for when in field.when.iter().flatten() {
            let target = earlier.iter().find(|other| other.key == when.key && other.kind != Kind::External);
            let Some(target) = target else {
                return Err(format!("Form field condition must reference an earlier field: {key} -> {}", when.key));
            };
            let (fits, what) = match target.kind {
                Kind::Boolean => (when.value.is_boolean(), "a boolean"),
                Kind::Number | Kind::Integer => (when.value.is_number(), "a number"),
                _ => (when.value.is_string(), "a string"),
            };
            if !fits {
                return Err(format!("Form field condition value must be {what}: {key} -> {}", when.key));
            }
            if when.value.as_str().is_some_and(|value| !target.offers(value)) {
                let text = "Form field condition value must be one of the field's options";
                return Err(format!("{text}: {key} -> {}", when.key));
            }
        }
    }
    Ok(())
}

pub fn check_answer(fields: &[Field], answer: &Answer) -> Result<(), String> {
    if let Some(key) = answer.keys().find(|key| !fields.iter().any(|field| field.key == **key)) {
        return Err(format!("Unknown form field: {key}"));
    }
    for field in fields {
        let key = &field.key;
        let value = answer.get(key);
        if field.kind == Kind::External {
            match value {
                Some(Value::Bool(true)) => continue,
                _ => return Err(format!("External form field must be acknowledged: {key}")),
            }
        }
        let counts = field.when.iter().flatten().all(|when| when.holds(answer));
        match value {
            None if field.required == Some(true) && counts => {
                return Err(format!("Missing required form field: {key}"));
            }
            None => {}
            Some(_) if !counts => return Err(format!("Form field is not active: {key}")),
            Some(value) => field.check(value).map_err(|problem| format!("{problem}: {key}"))?,
        }
    }
    Ok(())
}

impl When {
    fn holds(&self, answer: &Answer) -> bool {
        let equal = match answer.get(&self.key) {
            None => return false,
            Some(Value::Array(items)) => items.contains(&self.value),
            Some(value) => *value == self.value,
        };
        equal == (self.op == Compare::Eq)
    }
}

impl Field {
    /// Whether the value is one of the options, or does not have to be.
    fn offers(&self, value: &str) -> bool {
        let options = self.options.as_ref().filter(|_| self.custom != Some(true));
        options.is_none_or(|options| options.iter().any(|option| option.value == value))
    }

    fn check(&self, value: &Value) -> Result<(), &'static str> {
        let refuse = |bad: bool, problem| if bad { Err(problem) } else { Ok(()) };
        let required = self.required == Some(true);
        match self.kind {
            Kind::String => {
                let text = value.as_str().ok_or("Expected string for form field")?;
                let length = text.encode_utf16().count();
                refuse(required && text.is_empty(), "Missing required form field")?;
                refuse(self.min_length.is_some_and(|least| length < least), "Form field is too short")?;
                refuse(self.max_length.is_some_and(|most| length > most), "Form field is too long")?;
                if let Some(pattern) = &self.pattern {
                    let pattern = Regex::new(pattern).map_err(|_| "Form field has invalid pattern")?;
                    refuse(!pattern.is_match(text), "Form field does not match pattern")?;
                }
                if let Some(format) = self.format {
                    format.check(text)?;
                }
                refuse(!self.offers(text), "Invalid option for form field")
            }
            Kind::Number | Kind::Integer => {
                let number = value.as_f64().ok_or("Expected number for form field")?;
                let whole = self.kind == Kind::Number || number.fract() == 0.0;
                refuse(!whole, "Expected integer for form field")?;
                refuse(self.minimum.is_some_and(|least| number < least), "Form field is too small")?;
                refuse(self.maximum.is_some_and(|most| number > most), "Form field is too large")
            }
            Kind::Boolean => refuse(!value.is_boolean(), "Expected boolean for form field"),
            Kind::Multiselect => {
                let items = value.as_array().and_then(|items| items.iter().map(Value::as_str).collect());
                let items: Vec<&str> = items.ok_or("Expected string array for form field")?;
                refuse(required && items.is_empty(), "Missing required form field")?;
                let count = items.len();
                refuse(self.min_items.is_some_and(|least| count < least), "Too few selections for form field")?;
                refuse(self.max_items.is_some_and(|most| count > most), "Too many selections for form field")?;
                refuse(!items.iter().all(|item| self.offers(item)), "Invalid option for form field")
            }
            Kind::External => Ok(()),
        }
    }
}

impl Format {
    fn check(self, text: &str) -> Result<(), &'static str> {
        let (fits, problem) = match self {
            Self::Email => {
                let parts = text.split_once('@').filter(|(name, _)| !name.is_empty());
                let host = parts.and_then(|(_, host)| host.rsplit_once('.'));
                let named = host.is_some_and(|(name, end)| !name.is_empty() && !end.is_empty());
                let plain = !text.contains(char::is_whitespace) && text.matches('@').count() == 1;
                (named && plain, "Expected email for form field")
            }
            Self::Uri => (url::Url::parse(text).is_ok(), "Expected URI for form field"),
            Self::Date => (
                NaiveDate::parse_from_str(text, "%Y-%m-%d").is_ok() && text.len() == 10,
                "Expected date for form field",
            ),
            Self::DateTime => (DateTime::parse_from_rfc3339(text).is_ok(), "Expected date-time for form field"),
        };
        if fits { Ok(()) } else { Err(problem) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(fields: Value, answer: Value) -> String {
        let fields: Vec<Field> = serde_json::from_value(fields).unwrap();
        check_fields(&fields).unwrap();
        let Value::Object(answer) = answer else { unreachable!() };
        check_answer(&fields, &answer).err().unwrap_or_default()
    }

    #[test]
    fn answers() {
        let pick = json!([{"key": "a", "type": "string", "options": [{"value": "x", "label": "X"}]}]);
        assert_eq!(check(pick.clone(), json!({"a": "x"})), "");
        assert_eq!(check(pick.clone(), json!({"a": "y"})), "Invalid option for form field: a");
        assert_eq!(check(pick, json!({"b": "y"})), "Unknown form field: b");
        let mail = json!([{"key": "a", "type": "string", "format": "email", "required": true}]);
        assert_eq!(check(mail.clone(), json!({})), "Missing required form field: a");
        assert_eq!(check(mail.clone(), json!({"a": "me@home"})), "Expected email for form field: a");
        assert_eq!(check(mail, json!({"a": "me@home.org"})), "");
    }

    #[test]
    fn fields_that_depend_on_others() {
        let when = json!([{"key": "a", "op": "eq", "value": true}]);
        let fields = json!([
            {"key": "a", "type": "boolean"},
            {"key": "b", "type": "integer", "required": true, "minimum": 2, "when": when},
        ]);
        assert_eq!(check(fields.clone(), json!({"a": false})), "");
        assert_eq!(check(fields.clone(), json!({"a": true})), "Missing required form field: b");
        assert_eq!(check(fields.clone(), json!({"a": false, "b": 3})), "Form field is not active: b");
        assert_eq!(check(fields, json!({"a": true, "b": 1})), "Form field is too small: b");
    }
}
