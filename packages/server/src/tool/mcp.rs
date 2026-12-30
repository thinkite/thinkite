//! The tools that scripts reach: those of tool servers, those that read what the servers offer besides, and those for
//! models and other sessions.

use std::sync::Arc;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use rmcp::model::{ContentBlock, ResourceContents};
use serde::Deserialize;
use serde_json::{Value, json};

use super::output::Limits;
use super::sessions::Act;
use super::{Call, Failure, Output, fields, models};
use crate::browser;
use crate::mcp::Offered;
use crate::permission::{Wish, never};
use crate::run::Turn;
use crate::session::message::{Content, Problem};

/// What there is to say about the tools that do not come from a server.
pub const HARNESS: &str =
    "Tools for reading MCP resources, searching the available models and working with other sessions.";
const LIST: &str = "harness_list_mcp_resources";
const READ: &str = "harness_read_mcp_resource";

/// A model can look at these.
const SEEN: [&str; 5] = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"];

/// A tool that the model is meant to reach from a script.
#[derive(Clone)]
pub enum Scripted {
    Offered(Arc<Offered>),
    List,
    Read,
    Models,
    Session(Act),
}

impl Scripted {
    /// Those that do not come from a server.
    pub const HARNESS: [Self; 6] = [
        Self::List,
        Self::Read,
        Self::Models,
        Self::Session(Act::List),
        Self::Session(Act::Create),
        Self::Session(Act::Prompt),
    ];

    pub fn find(turn: &Turn, name: &str) -> Option<Self> {
        let own = Self::HARNESS.into_iter().find(|tool| tool.name() == name);
        let offered = || turn.offered.iter().find(|tool| tool.name() == name).cloned().map(Self::Offered);
        own.or_else(offered).filter(|_| !never(&turn.rules, name))
    }

    /// How a script calls it.
    pub fn expression(&self) -> String {
        match self {
            Self::Offered(tool) => tool.expression(),
            own => own.name().replacen("harness_", "tools.harness.", 1),
        }
    }

    /// Its name for the rules.
    pub fn name(&self) -> String {
        match self {
            Self::Offered(tool) => tool.name(),
            Self::List => LIST.to_owned(),
            Self::Read => READ.to_owned(),
            Self::Models => models::NAME.to_owned(),
            Self::Session(act) => act.name().to_owned(),
        }
    }

    pub fn description(&self) -> &str {
        match self {
            Self::Offered(tool) => tool.tool.description.as_deref().unwrap_or_default(),
            Self::List => {
                "List documents, records, and other data exposed by MCP servers. Use this when the user refers to \
                 something that is not a local file, such as a URI with a custom scheme, then load a match with \
                 read_mcp_resource. Each entry names the server to read it from. Templates are resources addressed by a \
                 parameter such as a record ID; fill in the uriTemplate placeholders before reading."
            }
            Self::Read => {
                "Read one MCP resource by server and URI. Not for local files. Always return the full contents rather \
                 than slicing or filtering them; oversized output is truncated automatically and the full content is \
                 saved to a file you can read. Images and PDFs are shown to you directly."
            }
            Self::Models => models::DESCRIPTION,
            Self::Session(act) => act.description(),
        }
    }

    /// What there is to say about all the tools of the namespace.
    pub fn namespace_description(&self) -> &str {
        match self {
            Self::Offered(_) => "",
            _ => HARNESS,
        }
    }

    pub fn schema(&self) -> Value {
        let text = |description: &str| json!({"type": "string", "description": description});
        match self {
            Self::Offered(tool) => Value::Object((*tool.tool.input_schema).clone()),
            Self::List => json!({
                "type": "object",
                "properties": {"server": text("MCP server name as configured. Omit to list every server.")},
                "additionalProperties": false,
            }),
            Self::Read => json!({
                "type": "object",
                "properties": {
                    "server": text("The server field of the discovered resource."),
                    "uri": text("Exact resource URI from discovery, an expanded uriTemplate, or the user."),
                },
                "required": ["server", "uri"],
                "additionalProperties": false,
            }),
            Self::Models => models::schema(),
            Self::Session(act) => act.schema(),
        }
    }

    /// What a script gets back. Without a schema it could be anything.
    pub fn output_schema(&self) -> Value {
        const OPTIONAL: [&str; 3] = ["description", "mimeType", "_meta"];
        let object = |fields: Value| {
            let names = fields.as_object().into_iter().flatten().map(|(name, _)| name.as_str());
            let required: Vec<_> = names.filter(|name| !OPTIONAL.contains(name)).collect();
            json!({"type": "object", "properties": fields, "required": required})
        };
        let list = |items: Value| json!({"type": "array", "items": items});
        let text = json!({"type": "string"});
        match self {
            Self::Offered(tool) => tool.tool.output_schema.as_deref().cloned().map_or_else(|| json!({}), Value::Object),
            Self::List => {
                let entry = |address: &str| {
                    list(object(json!({
                        "server": text, "name": text, address: text, "description": text, "mimeType": text,
                    })))
                };
                object(json!({"resources": entry("uri"), "templates": entry("uriTemplate")}))
            }
            Self::Read => {
                let part = |kind: &str| {
                    object(json!({
                        "type": {"const": kind}, "uri": text, kind: text, "mimeType": text, "_meta": {"type": "object"},
                    }))
                };
                let contents = list(json!({"anyOf": [part("text"), part("blob")]}));
                object(json!({"server": text, "uri": text, "contents": contents}))
            }
            Self::Models => models::output_schema(),
            Self::Session(act) => act.output_schema(),
        }
    }

    pub async fn run(&self, call: &Call<'_>, input: Value, limits: &Limits) -> Result<Output, Failure> {
        match self {
            Self::Offered(tool) => run(tool, call, input, limits).await,
            Self::List => list(call, input).await,
            Self::Read => read(call, input).await,
            Self::Models => models::run(call, input),
            Self::Session(act) => act.run(call, input).await,
        }
    }
}

fn joined(parts: impl Iterator<Item = String>) -> String {
    parts.collect::<Vec<_>>().join("\n")
}

/// Calls a tool of a server.
async fn run(tool: &Offered, call: &Call<'_>, input: Value, limits: &Limits) -> Result<Output, Failure> {
    let any = || vec!["*".to_owned()];
    let metadata = Some(json!({"input": input}));
    call.ask(Wish { action: &tool.name(), resources: any(), save: any(), metadata }).await?;
    let turn = call.turn;
    // A subagent works in the browser of whoever sent it.
    let family = turn.session.parent.as_deref().unwrap_or(&turn.log.session);
    let session = if tool.server == browser::NAME { family } else { &turn.log.session };
    let result = turn.place.call(tool, fields(input), session).await.map_err(Failure::new)?;
    if result.is_error == Some(true) {
        let texts = result.content.iter().filter_map(|part| Some(part.as_text()?.text.clone()));
        let text = joined(texts).trim().to_owned();
        return Err(Failure::new(match result.structured_content {
            // A script can read the data, and the model rather the text.
            Some(value) if call.in_script || text.is_empty() => value.to_string(),
            _ if !text.is_empty() => text,
            _ => "MCP tool returned an error".to_owned(),
        }));
    }
    let mut output = Output::default();
    for part in result.content {
        output.content.extend(shown(part, limits).await?);
    }
    if call.in_script {
        let texts = output.content.iter().filter_map(|part| match part {
            Content::Text { text } => Some(text.clone()),
            Content::File { .. } => None,
        });
        let text = joined(texts);
        // Models expect data to be data already, even if the server does not promise any.
        let is_data = tool.tool.output_schema.is_none() && text.starts_with(['{', '[']);
        let data = is_data.then(|| serde_json::from_str(&text).ok()).flatten();
        output.value = Some(match result.structured_content {
            Some(value) => value,
            None if text.is_empty() => Value::Null,
            None => data.unwrap_or_else(|| text.into()),
        });
        return Ok(output);
    }
    if output.content.is_empty() {
        output.content.push(Content::text(result.structured_content.unwrap_or_default().to_string()));
    }
    Ok(output)
}

/// The type without what may stand behind it.
fn essence(mime: &str) -> String {
    mime.split(';').next().unwrap_or_default().trim().to_lowercase()
}

fn is_text(mime: &str) -> bool {
    let names = ["json", "xml", "javascript", "x-javascript", "yaml", "x-yaml", "toml", "x-sh", "sql", "graphql"];
    let Some((kind, name)) = mime.split_once('/') else { return false };
    kind == "text"
        || (kind == "application" && names.contains(&name))
        || name.ends_with("+json")
        || name.ends_with("+xml")
}

/// What the model gets to see of a part of the result.
async fn shown(part: ContentBlock, limits: &Limits) -> Result<Option<Content>, Failure> {
    let (data, mime, label) = match part {
        ContentBlock::Text(text) => return Ok(Some(Content::text(text.text))),
        ContentBlock::ResourceLink(link) => return Ok(Some(Content::text(link.uri))),
        ContentBlock::Image(image) => (image.data, image.mime_type, None),
        ContentBlock::Audio(audio) => (audio.data, audio.mime_type, None),
        ContentBlock::Resource(embedded) => match embedded.resource {
            ResourceContents::TextResourceContents { text, .. } => return Ok(Some(Content::text(text))),
            ResourceContents::BlobResourceContents { uri, mime_type: Some(mime), blob, .. } => (blob, mime, Some(uri)),
            ResourceContents::BlobResourceContents { uri, .. } => return Ok(Some(Content::text(uri))),
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    let kind = essence(&mime);
    if SEEN.contains(&kind.as_str()) {
        return Ok(Some(Content::File { uri: format!("data:{kind};base64,{data}"), mime: kind, name: None }));
    }
    let label = label.unwrap_or_else(|| "content".to_owned());
    let bytes = BASE64_STANDARD.decode(&data).map_err(|_| Failure::new("The server sent data that is not base64"))?;
    if is_text(&kind) {
        let text = String::from_utf8_lossy(&bytes);
        return Ok(Some(Content::text(format!("[Resource {label} ({mime})]\n{text}"))));
    }
    let ending = mime_guess::get_mime_extensions_str(&kind).and_then(|endings| endings.first());
    let file =
        limits.keep(&bytes, ending.copied()).await.map_err(anyhow::Error::from).map_err(crate::error::Error::from)?;
    let size = bytes.len();
    Ok(Some(Content::text(format!("[Binary resource {label} ({mime}, {size} bytes) saved to {}]", file.display()))))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Which {
    server: Option<String>,
}

async fn list(call: &Call<'_>, input: Value) -> Result<Output, Failure> {
    let Which { server } = call.arguments(LIST, input)?;
    let place = &call.turn.place;
    let servers = server.clone().map_or_else(|| place.names(), |server| vec![server]);
    call.ask(Wish { action: LIST, resources: servers.clone(), save: servers, metadata: Some(json!({})) }).await?;
    let mut found = place.resources(server.as_deref()).await;
    found.leave_out_pages();
    let found = json!(found);
    Ok(Output::text(found.to_string()).giving(call, || found))
}

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Address {
    server: String,
    uri: String,
}

async fn read(call: &Call<'_>, input: Value) -> Result<Output, Failure> {
    let Address { server, uri } = call.arguments(READ, input)?;
    let wish = Wish {
        action: READ,
        resources: vec![format!("{server}:{uri}")],
        save: vec![format!("{server}:*")],
        metadata: Some(json!({"server": server, "uri": uri})),
    };
    call.ask(wish).await?;
    let found = call.turn.place.read(&server, &uri).await;
    let found = found.map_err(|error| Problem::new("unknown", error))?;
    let (mut content, mut plain, mut has_file) = (vec![], vec![], false);
    for part in found.contents {
        match part {
            ResourceContents::TextResourceContents { uri, mime_type, text, .. } => {
                content.push(Content::text(format!("[Resource {uri}]\n{text}")));
                let mut shown = json!({"type": "text", "uri": uri, "text": text});
                shown
                    .as_object_mut()
                    .zip(mime_type)
                    .map(|(shown, mime)| shown.insert("mimeType".to_owned(), mime.into()));
                plain.push(shown);
            }
            ResourceContents::BlobResourceContents { uri, mime_type, blob, .. } => {
                let mime = mime_type.as_deref().map(essence).filter(|mime| SEEN.contains(&mime.as_str()));
                if let Some(mime) = mime {
                    has_file = true;
                    content.push(Content::text(format!("[Resource {uri} ({mime})]")));
                    content.push(Content::File { uri: format!("data:{mime};base64,{blob}"), mime, name: None });
                }
                let mut shown = json!({"type": "blob", "uri": uri, "blob": blob});
                shown
                    .as_object_mut()
                    .zip(mime_type)
                    .map(|(shown, mime)| shown.insert("mimeType".to_owned(), mime.into()));
                plain.push(shown);
            }
            _ => {}
        }
    }
    let found = json!({"server": server, "uri": uri, "contents": plain});
    if !has_file {
        // In a script nobody but the script needs to read it.
        content = vec![Content::text(found.to_string())];
    }
    Ok(Output { content, ..Output::default() }.giving(call, || found))
}
