//! What a tool server may want from us: the folder, an answer of the user, or another look at its lists.

#![expect(deprecated, reason = "older servers still ask for the folder")]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rmcp::model::{
    ClientConfig, CustomNotification, ElicitRequestParams, ElicitResult, ElicitationAction, ErrorData, ListRootsResult,
    Root, ServerNotification,
};
use rmcp::service::{NotificationContext, RequestContext};
use rmcp::{ClientHandler, RoleClient};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc::UnboundedSender;
use url::Url;

use crate::form::{Answer, Choice, EVERYBODY, Field, Forms, Kind, New, Settled};
use crate::id;
use crate::project::Location;

const LINK: &str = "elicitation";

/// Something a server offers that may change.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum List {
    Tools,
    Prompts,
    Resources,
}

/// Answers one server.
#[derive(Clone)]
pub struct Handler {
    pub server: Arc<str>,
    pub location: Location,
    pub forms: Arc<Forms>,
    pub changed: UnboundedSender<List>,
    /// Forms that send the user to another page, by the name the server has for them.
    pub links: Arc<Mutex<HashMap<String, String>>>,
}

impl Handler {
    pub fn notice(&self, notice: &ServerNotification) {
        let list = match notice {
            ServerNotification::ToolListChangedNotification(_) => List::Tools,
            ServerNotification::PromptListChangedNotification(_) => List::Prompts,
            ServerNotification::ResourceListChangedNotification(_) => List::Resources,
            _ => return,
        };
        self.tell(list);
    }

    fn tell(&self, list: List) {
        // Fails only when the connection is being closed.
        let _ = self.changed.send(list);
    }

    async fn ask(&self, wanted: ElicitRequestParams) -> Result<Option<Answer>, ErrorData> {
        let form = id::ascending("frm");
        let metadata = |message: String| {
            let mut metadata = Map::new();
            metadata.insert("kind".to_owned(), "mcp-elicitation".into());
            metadata.insert("server".to_owned(), (*self.server).into());
            metadata.insert("message".to_owned(), message.into());
            metadata
        };
        let (metadata, fields) = match wanted {
            ElicitRequestParams::FormElicitationParams { message, requested_schema, .. } => {
                let required = requested_schema.required.clone().unwrap_or_default();
                let order = requested_schema.property_order.clone();
                let names = order.unwrap_or_else(|| requested_schema.properties.keys().cloned().collect());
                let field = |name: String| {
                    let schema = requested_schema.properties.get(&name)?;
                    let schema = serde_json::to_value(schema).ok()?;
                    let required = required.contains(&name);
                    Some(field(name, &schema, required))
                };
                (metadata(message), names.into_iter().filter_map(field).collect::<Vec<_>>())
            }
            ElicitRequestParams::UrlElicitationParams { message, url, elicitation_id, .. } => {
                let mut metadata = metadata(message);
                if !elicitation_id.is_empty() {
                    metadata.insert("elicitationID".to_owned(), elicitation_id.as_str().into());
                    self.links.lock().unwrap().insert(elicitation_id, form.clone());
                }
                (metadata, vec![Field { url: Some(url), ..Field::new(LINK.to_owned(), Kind::External) }])
            }
            _ => return Ok(None),
        };
        if fields.is_empty() {
            return Ok(Some(Answer::new()));
        }
        let title = format!("{} is requesting input", self.server);
        let new = New { id: Some(form.clone()), title, metadata: Some(metadata), fields };
        let answer = self.forms.ask(EVERYBODY, self.location.clone(), new).await;
        self.links.lock().unwrap().retain(|_, known| *known != form);
        answer.map(Settled::answer).map_err(|error| ErrorData::invalid_params(error.to_string(), None))
    }
}

/// How a question of the server looks in a form.
fn field(name: String, schema: &Value, required: bool) -> Field {
    let text = |key: &str| schema[key].as_str().map(str::to_owned);
    let size = |key: &str| schema[key].as_u64().and_then(|size| usize::try_from(size).ok());
    let choices = |list: &Value| {
        let choice = |one: &Value| {
            let value = one.as_str().or_else(|| one["const"].as_str())?;
            let label = one["title"].as_str().unwrap_or(value);
            Some(Choice { value: value.to_owned(), label: label.to_owned(), description: None })
        };
        list.as_array().map(|list| list.iter().filter_map(choice).collect::<Vec<_>>())
    };
    // Some servers write "string with format email" as a title.
    let kinds = ["boolean", "string", "number", "integer", "array", "object"];
    let is_machine_made = |title: &String| {
        let title = title.trim().to_lowercase();
        let mut words = title.split_whitespace();
        words.next().is_some_and(|word| kinds.contains(&word)) && matches!(words.next(), None | Some("with" | "in"))
    };
    let description = text("description");
    let title = text("title").filter(|title| !is_machine_made(title)).or_else(|| description.clone());
    let title = title.unwrap_or_else(|| name.clone());
    let kind = match schema["type"].as_str() {
        Some("boolean") => Kind::Boolean,
        Some("number") => Kind::Number,
        Some("integer") => Kind::Integer,
        Some("array") => Kind::Multiselect,
        _ => Kind::String,
    };
    let mut options = match kind {
        Kind::Multiselect => choices(&schema["items"]["anyOf"]).or_else(|| choices(&schema["items"]["enum"])),
        Kind::String => choices(&schema["oneOf"]).or_else(|| choices(&schema["enum"])),
        _ => None,
    };
    for (option, name) in options.iter_mut().flatten().zip(schema["enumNames"].as_array().into_iter().flatten()) {
        option.label = name.as_str().unwrap_or(&option.label).to_owned();
    }
    Field {
        description: description.filter(|description| *description != title),
        title: Some(title),
        required: required.then_some(true),
        format: serde_json::from_value(schema["format"].clone()).ok(),
        min_length: size("minLength"),
        max_length: size("maxLength"),
        minimum: schema["minimum"].as_f64(),
        maximum: schema["maximum"].as_f64(),
        min_items: size("minItems"),
        max_items: size("maxItems"),
        default: schema.get("default").cloned(),
        custom: options.is_some().then_some(false),
        options,
        ..Field::new(name, kind)
    }
}

impl ClientHandler for Handler {
    fn get_info(&self) -> ClientConfig {
        super::client::identity()
    }

    async fn list_roots(&self, _: RequestContext<RoleClient>) -> Result<ListRootsResult, ErrorData> {
        let folder = Url::from_directory_path(&self.location.directory);
        let folder = folder.map_err(|()| ErrorData::internal_error("The folder has no address", None))?;
        Ok(ListRootsResult::new(vec![Root::new(folder.as_str().trim_end_matches('/'))]))
    }

    async fn create_elicitation(
        &self,
        wanted: ElicitRequestParams,
        context: RequestContext<RoleClient>,
    ) -> Result<ElicitResult, ErrorData> {
        let is_link = matches!(wanted, ElicitRequestParams::UrlElicitationParams { .. });
        let answer = tokio::select! {
            answer = self.ask(wanted) => answer?,
            () = context.ct.cancelled() => None,
        };
        Ok(match answer {
            Some(_) if is_link => ElicitResult::new(ElicitationAction::Accept),
            Some(answer) => ElicitResult::new(ElicitationAction::Accept).with_content(Value::Object(answer)),
            None => ElicitResult::new(ElicitationAction::Cancel),
        })
    }

    async fn on_tool_list_changed(&self, _: NotificationContext<RoleClient>) {
        self.tell(List::Tools);
    }

    async fn on_prompt_list_changed(&self, _: NotificationContext<RoleClient>) {
        self.tell(List::Prompts);
    }

    async fn on_resource_list_changed(&self, _: NotificationContext<RoleClient>) {
        self.tell(List::Resources);
    }

    /// The user is done on the other page.
    async fn on_custom_notification(&self, notice: CustomNotification, _: NotificationContext<RoleClient>) {
        if notice.method != "notifications/elicitation/complete" {
            return;
        }
        let name = notice.params.as_ref().and_then(|params| params["elicitationId"].as_str());
        let form = name.and_then(|name| self.links.lock().unwrap().remove(name));
        if let (Some(form), Value::Object(done)) = (form, json!({LINK: true})) {
            let _ = self.forms.reply(EVERYBODY, &form, Settled::Answer(done));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn questions_become_fields() {
        let name = field(
            "mail".to_owned(),
            &json!({"type": "string", "title": "string with format email", "format": "email"}),
            true,
        );
        assert_eq!((name.title.as_deref(), name.required, name.custom), (Some("mail"), Some(true), None));
        assert!(name.format.is_some());
        let schema = json!({"type": "string", "description": "Size", "enum": ["s", "l"], "enumNames": ["Small"]});
        let size = field("size".to_owned(), &schema, false);
        let labels: Vec<_> = size.options.iter().flatten().map(|option| option.label.as_str()).collect();
        assert_eq!((size.title.as_deref(), size.description, size.custom), (Some("Size"), None, Some(false)));
        assert_eq!(labels, ["Small", "l"]);
    }
}
