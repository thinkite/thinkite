//! The settings themselves. A value that does not fit is dropped, and everything else in the file still counts.

use indexmap::IndexMap;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use serde_with::skip_serializing_none;

use crate::session::Rule;

/// Sections whose type is `Value` are passed on as they are. They get a type of their own with the feature that uses them.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    #[serde(rename = "$schema", deserialize_with = "fitting")]
    schema: Option<String>,
    #[serde(deserialize_with = "fitting")]
    pub shell: Option<String>,
    #[serde(deserialize_with = "fitting")]
    pub model: Option<ModelChoice>,
    #[serde(deserialize_with = "fitting")]
    pub default_agent: Option<String>,
    #[serde(deserialize_with = "fitting")]
    update: Option<Update>,
    #[serde(deserialize_with = "fitting")]
    share: Option<Share>,
    #[serde(deserialize_with = "fitting")]
    enterprise: Option<Enterprise>,
    #[serde(deserialize_with = "fitting")]
    username: Option<String>,
    #[serde(deserialize_with = "fitting")]
    timezone: Option<String>,
    #[serde(deserialize_with = "fitting")]
    automations: Option<bool>,
    #[serde(deserialize_with = "fitting_items")]
    pub permissions: Option<Vec<Rule>>,
    policies: Option<Value>,
    #[serde(deserialize_with = "fitting_fields")]
    pub agents: Option<IndexMap<String, Agent>>,
    #[serde(deserialize_with = "fitting")]
    pub snapshots: Option<bool>,
    watcher: Option<Value>,
    formatter: Option<Value>,
    lsp: Option<Value>,
    media: Option<Value>,
    pub tool_output: Option<Value>,
    pub mcp: Option<Value>,
    #[serde(deserialize_with = "fitting")]
    pub compaction: Option<Compaction>,
    #[serde(deserialize_with = "fitting_items")]
    pub skills: Option<Vec<String>>,
    #[serde(deserialize_with = "fitting_fields")]
    pub commands: Option<IndexMap<String, Command>>,
    #[serde(deserialize_with = "fitting_items")]
    pub instructions: Option<Vec<String>>,
    references: Option<Value>,
    pub websearch: Option<Value>,
    plugins: Option<Value>,
    worktree: Option<Value>,
    warming: Option<Value>,
    pub providers: Option<Value>,
    identities: Option<Value>,
    pub experimental: Option<Value>,
    /// The old way to choose the model that writes titles.
    #[serde(skip_serializing, deserialize_with = "fitting")]
    small_model: Option<ModelChoice>,
}

impl Settings {
    pub fn read(value: Value) -> serde_json::Result<Self> {
        let mut settings: Self = serde_json::from_value(value)?;
        if let Some(model) = settings.small_model.take() {
            let agents = settings.agents.get_or_insert_default();
            if !agents.contains_key("title") {
                agents.shift_insert(0, "title".to_owned(), Agent { model: Some(model), ..Agent::default() });
            }
        }
        Ok(settings)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Update {
    Disable,
    Notify,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Share {
    Manual,
    Auto,
    Disabled,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Enterprise {
    url: Option<String>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Agent {
    pub model: Option<ModelChoice>,
    pub request: Option<Request>,
    pub system: Option<String>,
    pub description: Option<String>,
    pub mode: Option<Mode>,
    pub hidden: Option<bool>,
    #[serde(default, deserialize_with = "color")]
    pub color: Option<String>,
    pub steps: Option<std::num::NonZeroU32>,
    pub disabled: Option<bool>,
    pub permissions: Option<Vec<Rule>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Subagent,
    Primary,
    All,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub headers: Option<IndexMap<String, String>>,
    pub body: Option<Map<String, Value>>,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Compaction {
    pub auto: Option<bool>,
    /// Whether a summary may be written ahead of time.
    pub background: Option<bool>,
    pub keep: Option<Keep>,
    pub buffer: Option<Buffer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Keep {
    pub tokens: Option<u64>,
}

/// What stays free of the window of a model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Buffer {
    Tokens(u64),
    Share(Percent),
}

/// From 1% to just below 100%, such as `12.5%`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Percent(f64);

impl Percent {
    pub fn value(&self) -> f64 {
        self.0
    }
}

impl TryFrom<String> for Percent {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let number = text.strip_suffix('%').and_then(|number| number.parse().ok());
        number.filter(|number| (1.0..100.0).contains(number)).map(Self).ok_or("Expected a share such as 20%")
    }
}

impl From<Percent> for String {
    fn from(percent: Percent) -> Self {
        format!("{}%", percent.0)
    }
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Command {
    pub template: String,
    pub description: Option<String>,
    pub agent: Option<String>,
    pub model: Option<ModelChoice>,
    pub subagent: Option<bool>,
    pub subtask: Option<bool>,
}

/// Written as `provider/model`, `provider/model#variant` or with one field for each part.
#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "Written")]
pub struct ModelChoice {
    #[serde(rename = "providerID")]
    pub provider: String,
    pub model: String,
    pub variant: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Written {
    Short(String),
    Long {
        #[serde(rename = "providerID")]
        provider: String,
        model: String,
        variant: Option<String>,
    },
}

impl TryFrom<Written> for ModelChoice {
    type Error = &'static str;

    fn try_from(written: Written) -> Result<Self, Self::Error> {
        let choice = match written {
            Written::Long { provider, model, variant } => Self { provider, model, variant },
            Written::Short(text) => {
                let (text, variant) = match text.split_once('#') {
                    Some((text, variant)) => (text, Some(variant.to_owned())),
                    None => (text.as_str(), None),
                };
                let (provider, model) = text.split_once('/').ok_or("a model needs a provider")?;
                Self { provider: provider.to_owned(), model: model.to_owned(), variant }
            }
        };
        let fits = |part: &str, without: &[char]| !part.is_empty() && !part.contains(without);
        let fine = fits(&choice.provider, &['/', '#'])
            && fits(&choice.model, &['#'])
            && choice.variant.as_deref().is_none_or(|variant| fits(variant, &['#']));
        fine.then_some(choice).ok_or("not the name of a model")
    }
}

/// Whether `text` names a model in the short form.
pub fn is_model(text: &str) -> bool {
    ModelChoice::try_from(Written::Short(text.to_owned())).is_ok()
}

fn fitting<'de, D: Deserializer<'de>, T: DeserializeOwned>(input: D) -> Result<Option<T>, D::Error> {
    Ok(serde_json::from_value(Value::deserialize(input)?).ok())
}

fn fitting_items<'de, D: Deserializer<'de>, T: DeserializeOwned>(input: D) -> Result<Option<Vec<T>>, D::Error> {
    let Value::Array(items) = Value::deserialize(input)? else { return Ok(None) };
    Ok(Some(items.into_iter().filter_map(|item| serde_json::from_value(item).ok()).collect()))
}

fn fitting_fields<'de, D: Deserializer<'de>, T: DeserializeOwned>(
    input: D,
) -> Result<Option<IndexMap<String, T>>, D::Error> {
    let Value::Object(fields) = Value::deserialize(input)? else { return Ok(None) };
    Ok(Some(fields.into_iter().filter_map(|(key, value)| Some((key, serde_json::from_value(value).ok()?))).collect()))
}

/// Only `#rrggbb`. An old color name does not spoil the agent.
fn color<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    let hex =
        |text: &String| text.len() == 7 && text.starts_with('#') && text[1..].chars().all(|c| c.is_ascii_hexdigit());
    Ok(fitting::<D, String>(input)?.filter(hex))
}
