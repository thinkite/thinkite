//! What is known of a model and of the provider that runs it. Clients see it in this shape.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use serde_with::skip_serializing_none;

pub type Fields = Map<String, Value>;

/// Writes `new` over `old`, field by field.
pub fn merge(old: &mut Fields, new: &Fields) {
    for (key, value) in new {
        match (old.get_mut(key), value) {
            (Some(Value::Object(old)), Value::Object(new)) => merge(old, new),
            _ => drop(old.insert(key.clone(), value.clone())),
        }
    }
}

/// What a provider, a model or a variant adds to requests.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Overlay {
    pub settings: Option<Fields>,
    pub headers: Option<IndexMap<String, String>>,
    pub body: Option<Fields>,
}

impl Overlay {
    /// Adds what is more important.
    pub fn add(&mut self, other: &Self) {
        for (old, new) in [(&mut self.settings, &other.settings), (&mut self.body, &other.body)] {
            if let Some(new) = new {
                merge(old.get_or_insert_default(), new);
            }
        }
        for (name, value) in other.headers.iter().flatten() {
            let headers = self.headers.get_or_insert_default();
            headers.retain(|old, _| !old.eq_ignore_ascii_case(name));
            headers.insert(name.clone(), value.clone());
        }
    }

    pub fn with_settings(settings: Value) -> Self {
        let Value::Object(settings) = settings else { return Self::default() };
        Self { settings: Some(settings), ..Self::default() }
    }

    pub fn with_body(body: Value) -> Self {
        let Value::Object(body) = body else { return Self::default() };
        Self { body: Some(body), ..Self::default() }
    }

    pub fn setting(&self, name: &str) -> Option<&str> {
        self.settings.as_ref()?.get(name)?.as_str()
    }

    pub fn set(&mut self, name: &str, value: impl Into<Value>) {
        self.settings.get_or_insert_default().insert(name.to_owned(), value.into());
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Activation {
    /// Offered once there is an account for it.
    #[default]
    Auto,
    Enabled,
}

#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Provider {
    pub id: String,
    /// The provider this one is another name for.
    pub canonical: Option<String>,
    #[serde(rename = "integrationID")]
    pub integration: Option<String>,
    pub name: String,
    pub activation: Activation,
    pub package: String,
    pub compatibility: Option<Fields>,
    #[serde(flatten)]
    pub overlay: Overlay,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Model {
    pub id: String,
    /// The name the provider knows it by.
    #[serde(rename = "modelID")]
    pub model: Option<String>,
    #[serde(rename = "providerID")]
    pub provider: String,
    pub canonical: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub name: String,
    pub family: Option<String>,
    pub package: Option<String>,
    pub compatibility: Option<Fields>,
    #[serde(flatten)]
    pub overlay: Overlay,
    pub capabilities: Capabilities,
    pub variants: Vec<Variant>,
    pub experimental: Option<Experimental>,
    pub time: Time,
    pub cost: Vec<Cost>,
    pub status: Status,
    pub enabled: bool,
    pub limit: Limit,
}

impl Model {
    pub fn new(provider: &str, id: &str) -> Self {
        Self {
            id: id.to_owned(),
            model: Some(id.to_owned()),
            provider: provider.to_owned(),
            canonical: None,
            kind: None,
            name: id.to_owned(),
            family: None,
            package: None,
            compatibility: None,
            overlay: Overlay::default(),
            capabilities: Capabilities::default(),
            variants: vec![],
            experimental: None,
            time: Time::default(),
            cost: vec![],
            status: Status::Active,
            enabled: true,
            limit: Limit { context: 200_000, input: None, output: 32_000 },
        }
    }

    /// The name the provider knows it by.
    pub fn name_there(&self) -> &str {
        self.model.as_deref().unwrap_or(&self.id)
    }

    pub fn is_chat(&self) -> bool {
        self.kind.as_deref().is_none_or(|kind| kind == "chat")
    }

    /// Whether it reads and writes text.
    pub fn knows_text(&self) -> bool {
        let text = |kinds: &[String]| kinds.is_empty() || kinds.iter().any(|kind| kind.starts_with("text"));
        text(&self.capabilities.input) && text(&self.capabilities.output)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Time {
    /// In milliseconds, 0 if nobody knows.
    pub released: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Alpha,
    Beta,
    Deprecated,
    Active,
}

#[skip_serializing_none]
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Capabilities {
    pub tools: bool,
    pub freeform: Option<Vec<String>>,
    pub input: Vec<String>,
    pub output: Vec<String>,
    pub temperature: Option<bool>,
}

impl Default for Capabilities {
    fn default() -> Self {
        let kinds = |kinds: &[&str]| kinds.iter().map(|kind| (*kind).to_owned()).collect();
        Self {
            tools: true,
            freeform: None,
            input: kinds(&["text", "image"]),
            output: kinds(&["text"]),
            temperature: None,
        }
    }
}

/// A way to use a model, most of the time how hard it thinks.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Variant {
    pub id: String,
    #[serde(flatten)]
    pub overlay: Overlay,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Experimental {
    /// What the model does when it is not told how hard to think.
    #[serde(rename = "defaultVariant")]
    pub variant: String,
}

/// Dollars for a million tokens.
#[skip_serializing_none]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Cost {
    /// Only for requests with more tokens than this.
    pub tier: Option<Tier>,
    pub input: f64,
    pub output: f64,
    pub cache: CacheCost,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CacheCost {
    pub read: f64,
    pub write: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Tier {
    Context { size: i64 },
}

impl Tier {
    pub fn size(&self) -> i64 {
        let Self::Context { size } = self;
        *size
    }
}

/// In tokens. 0 if nobody knows.
#[skip_serializing_none]
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Limit {
    pub context: u64,
    pub input: Option<u64>,
    pub output: u64,
}

impl Limit {
    /// How much the model can read, if anybody knows. What it can read altogether includes its answer.
    pub fn window(&self) -> Option<u64> {
        match (self.context, self.input.unwrap_or_default()) {
            (0, 0) => None,
            (0, limit) | (limit, 0) => Some(limit),
            (context, input) => Some(context.min(input)),
        }
    }
}
