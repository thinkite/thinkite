//! Changes single values in the user's settings file and leaves the rest of the text alone.

use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use indexmap::IndexMap;
use jsonc_parser::cst::{CstInputValue, CstObject, CstRootNode};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use super::files::{NAMES, SYNTAX};
use super::settings::is_model;
use crate::input::given;

/// The settings a client may change. `null` removes a value.
#[derive(Debug, Default, Deserialize)]
#[serde(rename = "object")]
pub struct Patch {
    #[serde(default, deserialize_with = "given")]
    shell: Option<Option<String>>,
    #[serde(default)]
    agents: IndexMap<String, AgentPatch>,
    #[serde(default)]
    experimental: ExperimentalPatch,
    /// These come with an account, so they have a call of their own.
    #[serde(skip)]
    providers: IndexMap<String, Option<Value>>,
}

impl Patch {
    pub fn provider(id: &str, settings: Option<Value>) -> Self {
        Self { providers: [(id.to_owned(), settings)].into(), ..Self::default() }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
struct AgentPatch {
    #[serde(default, deserialize_with = "given")]
    model: Option<Option<ModelName>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename = "object")]
struct ExperimentalPatch {
    #[serde(default, deserialize_with = "given")]
    mcp_apps: Option<Option<bool>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "Config.ModelShort")]
struct ModelName(#[serde(deserialize_with = "model_name")] String);

fn model_name<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    let name = String::deserialize(input)?;
    let shape = r"Expected a string matching the RegExp ^[^/#]+\/[^#]+(?:#[^#]+)?$";
    if is_model(&name) { Ok(name) } else { Err(serde::de::Error::custom(shape)) }
}

pub fn apply(folder: &Path, patch: &Patch) -> Result<()> {
    let existing = NAMES.iter().rev().map(|name| folder.join(name)).find(|file| file.is_file());
    let file = existing.unwrap_or_else(|| folder.join("thinkite.jsonc"));
    fs::create_dir_all(folder)?;
    change(&file, |root| edit(root, patch))
}

/// Switches a tool server on or off in the file that has it.
pub fn switch(file: &Path, server: &str, is_on: bool) -> Result<()> {
    change(file, |root| switch_in(root, server, is_on))
}

fn change(file: &Path, edit: impl FnOnce(&CstObject) -> Result<()>) -> Result<()> {
    let text = if file.exists() { fs::read_to_string(file)? } else { "{}\n".to_owned() };
    let mut text = changed(&text, edit).with_context(|| format!("cannot change {}", file.display()))?;
    if !text.ends_with('\n') {
        text.push('\n');
    }
    Ok(fs::write(file, text)?)
}

fn changed(text: &str, edit: impl FnOnce(&CstObject) -> Result<()>) -> Result<String> {
    let file = CstRootNode::parse(text, &SYNTAX)?;
    edit(&file.object_value_or_create().context("the file does not hold an object")?)?;
    Ok(file.to_string())
}

fn switch_in(root: &CstObject, server: &str, is_on: bool) -> Result<()> {
    let servers = root.object_value("mcp").and_then(|mcp| mcp.object_value("servers"));
    let server = servers.and_then(|servers| servers.object_value(server)).context("the server is not in it")?;
    if is_on {
        remove(&server, "disabled");
    } else {
        set(&server, "disabled", true.into());
    }
    Ok(())
}

fn edit(root: &CstObject, patch: &Patch) -> Result<()> {
    match &patch.shell {
        Some(Some(shell)) => set(root, "shell", shell.as_str().into()),
        Some(None) => remove(root, "shell"),
        None => {}
    }
    for (name, agent) in &patch.agents {
        match &agent.model {
            Some(Some(model)) => {
                set(&root.object_value_or_set("agents").object_value_or_set(name), "model", model.0.as_str().into());
            }
            Some(None) => remove_agent_model(root, name),
            None => {}
        }
    }
    for (id, provider) in &patch.providers {
        match provider {
            Some(provider) => set(&root.object_value_or_set("providers"), id, written(provider)),
            None => {
                let Some(providers) = root.object_value("providers") else { continue };
                remove(&providers, id);
                if providers.properties().is_empty() {
                    remove(root, "providers");
                }
            }
        }
    }
    match patch.experimental.mcp_apps {
        Some(Some(on)) => set(&root.object_value_or_set("experimental"), "mcp_apps", on.into()),
        Some(None) => {
            if let Some(experimental) = root.object_value("experimental") {
                remove(&experimental, "mcp_apps");
            }
        }
        None => {}
    }
    Ok(())
}

/// Also removes what is empty afterwards.
fn remove_agent_model(root: &CstObject, name: &str) {
    // An empty entry keeps `small_model` from choosing the model instead.
    let keep = name == "title" && root.get("small_model").is_some();
    if keep {
        root.object_value_or_set("agents").object_value_or_set(name);
    }
    let Some(agents) = root.object_value("agents") else { return };
    let Some(agent) = agents.object_value(name) else { return };
    remove(&agent, "model");
    if agent.properties().is_empty() && !keep {
        remove(&agents, name);
    }
    if agents.properties().is_empty() {
        remove(root, "agents");
    }
}

fn set(object: &CstObject, name: &str, value: CstInputValue) {
    match object.get(name) {
        Some(property) => property.set_value(value),
        None => drop(object.append(name, value)),
    }
}

fn written(value: &Value) -> CstInputValue {
    match value {
        Value::Null => CstInputValue::Null,
        Value::Bool(value) => (*value).into(),
        Value::Number(value) => CstInputValue::Number(value.to_string()),
        Value::String(value) => value.as_str().into(),
        Value::Array(values) => CstInputValue::Array(values.iter().map(written).collect()),
        Value::Object(fields) => {
            CstInputValue::Object(fields.iter().map(|(name, value)| (name.clone(), written(value))).collect())
        }
    }
}

fn remove(object: &CstObject, name: &str) {
    if let Some(property) = object.get(name) {
        property.remove();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn after(text: &str, patch: serde_json::Value) -> String {
        with(text, &serde_json::from_value(patch).unwrap())
    }

    fn with(text: &str, patch: &Patch) -> String {
        changed(text, |root| edit(root, patch)).unwrap()
    }

    #[test]
    fn keeps_comments_and_removes_what_is_empty() {
        let text = "{\n  // keep me\n  \"username\": \"you\"\n}\n";
        let new = after(text, json!({"agents": {"build": {"model": "a/b"}}}));
        assert!(new.contains("// keep me") && new.contains("\"model\": \"a/b\""), "{new}");
        assert_eq!(after(&new, json!({"agents": {"build": {"model": null}}})), text);

        let provider = |value| Patch::provider("mine", value);
        let new = with(text, &provider(Some(json!({"name": "Mine", "models": {"a/b": {"limit": {"context": 8}}}}))));
        assert!(new.contains("// keep me") && new.contains("\"context\": 8"), "{new}");
        assert_eq!(with(&new, &provider(None)), text);
    }

    #[test]
    fn switches_a_server() {
        let text = r#"{
  "mcp": {
    "servers": {
      // keep me
      "docs": {
        "type": "remote",
        "url": "https://a.com/{env:KEY}" // and me
      },
      "files": { "type": "local", "command": ["files"] }
    }
  }
}
"#;
        let off = changed(text, |root| switch_in(root, "docs", false)).unwrap();
        assert_eq!(off, text.replace("\" // and me", "\", // and me\n        \"disabled\": true"));
        assert_eq!(changed(&off, |root| switch_in(root, "docs", true)).unwrap(), text);
        assert!(changed(text, |root| switch_in(root, "nobody", false)).is_err());
    }
}
