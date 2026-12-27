//! Reads what models.dev says about a model.

use std::sync::LazyLock;

use chrono::{NaiveDate, Utc};
use indexmap::IndexMap;
use regex::Regex;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::info::{CacheCost, Capabilities, Cost, Experimental, Fields, Limit, Model, Overlay, Status, Tier, Time};
use super::package;
use super::variants::{self, Reasoning};

/// These serve many providers and have to be told which one it is.
const COMPATIBLE: [&str; 2] =
    ["@opencode/ai/providers/openai-compatible", "@opencode/ai/providers/anthropic-compatible"];

#[derive(Debug, Deserialize)]
pub struct Source {
    id: String,
    #[serde(rename = "type")]
    pub kind: String,
    name: String,
    family: Option<String>,
    release_date: String,
    status: Option<String>,
    modalities: Modalities,
    capabilities: Abilities,
    #[serde(default)]
    limit: Limits,
    #[serde(default)]
    cost: Prices,
    /// The first one is the usual one.
    api: IndexMap<String, Value>,
    recommended_api: Option<Value>,
    #[serde(default)]
    experimental: Modes,
}

#[derive(Debug, Deserialize)]
struct Modalities {
    input: Vec<String>,
    output: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Abilities {
    tools: Tools,
    reasoning: Reasoning,
    temperature: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct Tools {
    supported: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Limits {
    context: Option<f64>,
    input: Option<f64>,
    output: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Modes {
    modes: IndexMap<String, Value>,
}

/// Another way to run the same model, listed as a model of its own.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Mode {
    service_tier: Option<String>,
    cost: Option<Prices>,
    body: Option<Fields>,
    headers: Option<IndexMap<String, String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Api {
    base_url: Option<String>,
    capabilities: ApiAbilities,
    sdk: Sdk,
    compatibility: ApiFields,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ApiAbilities {
    tools: Option<Freeform>,
    reasoning: Option<Reasoning>,
    effort_updates: Option<bool>,
    system_updates: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Freeform {
    freeform: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Sdk {
    aisdk: Option<String>,
    opencodeai: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ApiFields {
    reasoning_field: Option<String>,
    max_tokens_field: Option<String>,
    media_input: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Prices {
    text: TextPrices,
    multipliers: Vec<Multiplier>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct TextPrices {
    input: Option<Price>,
    output: Option<Price>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Price {
    unit: Option<String>,
    price: Option<f64>,
    cache: Option<CachePrices>,
    overrides: Vec<Exception>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Exception {
    when: Fields,
    price: Option<f64>,
    cache: Option<CachePrices>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct CachePrices {
    read: Option<f64>,
    write: Option<WritePrice>,
    explicit: Option<ExplicitCache>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct ExplicitCache {
    write: Option<WritePrice>,
}

/// One price, or one for each time it is kept.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum WritePrice {
    One(f64),
    Many(IndexMap<String, f64>),
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Multiplier {
    when: Fields,
    factor: Value,
}

/// How a model is reached.
pub struct Route {
    pub package: String,
    pub base: Option<String>,
    reasoning: Option<Reasoning>,
    freeform: Option<Vec<String>>,
    compatibility: Option<Fields>,
}

fn read<T: DeserializeOwned>(value: &Value) -> Option<T> {
    T::deserialize(value).ok()
}

impl Source {
    /// The first of its APIs that this server can use.
    pub fn route(&self, provider: &str) -> Option<Route> {
        let recommended = self.recommended_api.as_ref().and_then(Value::as_str);
        let one = |(protocol, api): (&'_ String, &'_ Value)| {
            let api: Api = read(api)?;
            let ours = api.sdk.opencodeai.as_deref().filter(|name| package::Package::find(name).is_some());
            let package = match ours {
                Some(name) => name.to_owned(),
                None => {
                    let theirs = package::name(api.sdk.aisdk.as_deref()?, provider);
                    package::Package::find(&theirs).map(|_| theirs)?
                }
            };
            Some((protocol.clone(), api, package))
        };
        let mut usable = self.api.iter().filter_map(one).collect::<Vec<_>>();
        let best = usable.iter().position(|(protocol, ..)| Some(protocol.as_str()) == recommended).unwrap_or(0);
        if usable.is_empty() {
            return None;
        }
        let (_, api, package) = usable.swap_remove(best);
        Some(Route {
            compatibility: api.compatibility(),
            base: api.base_url.filter(|base| !base.is_empty()),
            reasoning: api.capabilities.reasoning,
            freeform: api.capabilities.tools.and_then(|tools| tools.freeform),
            package,
        })
    }

    /// Whether the user should not see it.
    pub fn is_hidden(&self) -> bool {
        self.status.as_deref() == Some("deprecated")
    }

    /// The model, and its other modes. `usual` is the package that most models of the provider use.
    pub fn models(&self, provider: &str, route: Route, usual: &str) -> Vec<Model> {
        let costs = self.cost.list();
        let kinds = |kinds: &[String]| {
            let mut broad: Vec<String> = vec![];
            for kind in kinds.iter().map(|kind| broad_kind(kind)) {
                if !broad.iter().any(|known| known == kind) {
                    broad.push(kind.to_owned());
                }
            }
            broad
        };
        let mut settings = Fields::new();
        if let Some(base) = &route.base {
            settings.insert("baseURL".to_owned(), base.as_str().into());
        }
        if COMPATIBLE.contains(&route.package.as_str()) {
            settings.insert("provider".to_owned(), provider.into());
        }
        let released = NaiveDate::parse_from_str(&self.release_date, "%Y-%m-%d")
            .or_else(|_| NaiveDate::parse_from_str(&format!("{}-01", self.release_date), "%Y-%m-%d"));
        let whole = |number: Option<f64>| number.map(|number| number as u64);
        let mut model = Model {
            kind: Some(self.kind.clone()),
            name: self.name.clone(),
            family: self.family.clone().filter(|family| !family.is_empty()),
            package: Some(route.package.clone()).filter(|package| package != usual),
            compatibility: route.compatibility,
            overlay: Overlay { settings: (!settings.is_empty()).then_some(settings), ..Overlay::default() },
            capabilities: Capabilities {
                tools: self.capabilities.tools.supported,
                freeform: route.freeform,
                input: kinds(&self.modalities.input),
                output: kinds(&self.modalities.output),
                temperature: self.capabilities.temperature,
            },
            time: Time {
                released: released.map_or(0, |date| date.and_time(Default::default()).and_utc().timestamp_millis()),
            },
            cost: costs.clone(),
            status: match self.status.as_deref() {
                Some("alpha") => Status::Alpha,
                Some("beta") => Status::Beta,
                Some("deprecated") => Status::Deprecated,
                _ => Status::Active,
            },
            limit: Limit {
                context: whole(self.limit.context).unwrap_or(0),
                input: whole(self.limit.input),
                output: whole(self.limit.output).unwrap_or(0),
            },
            ..Model::new(provider, &self.id)
        };
        let reasoning = route.reasoning.as_ref().unwrap_or(&self.capabilities.reasoning);
        model.variants = variants::of(&model, &route.package, reasoning);
        let usual = reasoning.usual(&model.variants).map(str::to_owned);
        model.experimental = usual.map(|variant| Experimental { variant });

        let mut models = vec![model];
        for (name, mode) in &self.experimental.modes {
            let Some(mode) = read::<Mode>(mode) else { continue };
            let mut other = models[0].clone();
            let mut letters = name.chars();
            let first = letters.next().map(|first| first.to_uppercase().to_string()).unwrap_or_default();
            other.id = format!("{}-{name}", self.id);
            other.name = format!("{} {first}{}", self.name, letters.as_str());
            other.cost = self.mode_cost(&costs, name, &mode);
            other.overlay.body = mode.body;
            other.overlay.headers = mode.headers;
            models.push(other);
        }
        for model in &mut models {
            cap(model);
        }
        models
    }

    /// The prices of a mode: its own, the usual ones times a factor, or those of its service tier.
    fn mode_cost(&self, usual: &[Cost], name: &str, mode: &Mode) -> Vec<Cost> {
        let Some((base, tiers)) = usual.split_first() else { return vec![] };
        let with = |first: Cost| [&[first], tiers].concat();
        if let Some(own) = &mode.cost {
            return with(own.list().swap_remove(0));
        }
        let tier = mode.service_tier.as_deref().unwrap_or(name);
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let fits = |multiplier: &&Multiplier| {
            multiplier.when.keys().all(|key| key == "service_tier" || key == "date")
                && multiplier.when.get("service_tier").is_some_and(|when| when["equals"] == tier)
                && multiplier.when.get("date").is_none_or(|when| is_now(when, &today))
        };
        if let Some(Multiplier { factor, .. }) = self.cost.multipliers.iter().find(fits) {
            let scale = |price: f64, path: &[&str]| (price * scaled(factor, path) * 1e10).round() / 1e10;
            return with(Cost {
                tier: None,
                input: scale(base.input, &["text", "input", "price"]),
                output: scale(base.output, &["text", "output", "price"]),
                cache: CacheCost {
                    read: scale(base.cache.read, &["text", "input", "cache", "read"]),
                    write: scale(base.cache.write, &["text", "input", "cache", "write"]),
                },
            });
        }
        usual.iter().map(|cost| self.cost.for_tier(cost, tier)).collect()
    }
}

impl Api {
    fn compatibility(&self) -> Option<Fields> {
        let known = |value: &Option<String>, all: &[&str]| value.clone().filter(|value| all.contains(&value.as_str()));
        let mut fields = Map::new();
        let mut add = |name: &str, value: Option<Value>| {
            if let Some(value) = value {
                fields.insert(name.to_owned(), value);
            }
        };
        let from = &self.compatibility;
        add("reasoningField", from.reasoning_field.clone().filter(|field| !field.is_empty()).map(Value::from));
        add("maxTokensField", known(&from.max_tokens_field, &["max_completion_tokens", "max_tokens"]).map(Value::from));
        add("mediaInput", known(&from.media_input, &["assets", "state", "root"]).map(Value::from));
        let yes = |ability: Option<bool>| ability.filter(|yes| *yes).map(Value::from);
        add("supportsEffortUpdates", yes(self.capabilities.effort_updates));
        add("supportsSystemUpdates", yes(self.capabilities.system_updates));
        (!fields.is_empty()).then_some(fields)
    }
}

/// `image/png` is an image.
fn broad_kind(mime: &str) -> &str {
    match mime.split('/').next().unwrap_or(mime) {
        _ if mime == "application/pdf" => "pdf",
        kind @ ("text" | "image" | "audio" | "video") => kind,
        _ => mime,
    }
}

impl Prices {
    /// Both prices, if they are for tokens.
    fn for_tokens(&self) -> Option<(&Price, &Price)> {
        let fits = |price: &&Price| price.price.is_some() && price.unit.as_deref().is_none_or(|unit| unit == "token");
        Some((self.text.input.as_ref().filter(fits)?, self.text.output.as_ref().filter(fits)?))
    }

    /// The usual prices, and those for long conversations.
    fn list(&self) -> Vec<Cost> {
        let Some((input, output)) = self.for_tokens() else { return vec![Cost::default()] };
        let base = Cost {
            tier: None,
            input: input.price.unwrap_or(0.0),
            output: output.price.unwrap_or(0.0),
            cache: CacheCost {
                read: input.cache.as_ref().and_then(|cache| cache.read).unwrap_or(0.0),
                write: input.cache.as_ref().and_then(CachePrices::write).unwrap_or(0.0),
            },
        };
        let mut tiers: IndexMap<i64, Cost> = IndexMap::new();
        let inputs = input.overrides.iter().map(|exception| (true, exception));
        let outputs = output.overrides.iter().map(|exception| (false, exception));
        for (is_input, exception) in inputs.chain(outputs) {
            let Some(size) = context_size(&exception.when).filter(|_| exception.when.len() == 1) else { continue };
            let cost = tiers.entry(size).or_insert_with(|| Cost { tier: Some(Tier::Context { size }), ..base.clone() });
            exception.apply(cost, is_input);
        }
        [base].into_iter().chain(tiers.into_values()).collect()
    }

    /// The prices of a service tier that are listed one by one.
    fn for_tier(&self, usual: &Cost, tier: &str) -> Cost {
        let mut cost = usual.clone();
        let Some((input, output)) = self.for_tokens() else { return cost };
        let size = usual.tier.as_ref().map(Tier::size);
        let fits = |exception: &&Exception| {
            exception.when.len() == if size.is_some() { 2 } else { 1 }
                && exception.when.get("service_tier").is_some_and(|when| when["equals"] == tier)
                && context_size(&exception.when) == size
        };
        for (is_input, price) in [(true, input), (false, output)] {
            if let Some(exception) = price.overrides.iter().find(fits) {
                exception.apply(&mut cost, is_input);
            }
        }
        cost
    }
}

impl Exception {
    fn apply(&self, cost: &mut Cost, is_input: bool) {
        if !is_input {
            cost.output = self.price.unwrap_or(cost.output);
            return;
        }
        cost.input = self.price.unwrap_or(cost.input);
        if let Some(cache) = &self.cache {
            cost.cache.read = cache.read.unwrap_or(cost.cache.read);
            cost.cache.write = cache.write().unwrap_or(cost.cache.write);
        }
    }
}

impl CachePrices {
    fn write(&self) -> Option<f64> {
        let first = |price: &Option<WritePrice>| match price.as_ref()? {
            WritePrice::One(price) => Some(*price),
            WritePrice::Many(prices) => prices.values().next().copied(),
        };
        first(&self.write).or_else(|| first(&self.explicit.as_ref()?.write))
    }
}

fn context_size(when: &Fields) -> Option<i64> {
    let context = when.get("context")?;
    context.get("gt").or_else(|| context.get("gte"))?.as_f64().map(|size| size as i64)
}

/// Days are written so that they compare like texts.
fn is_now(when: &Value, today: &str) -> bool {
    let holds = |key: &str, fits: fn(&str, &str) -> bool| {
        when.get(key).and_then(Value::as_str).is_none_or(|day| fits(today, day))
    };
    holds("lt", |today, day| today < day)
        && holds("lte", |today, day| today <= day)
        && holds("gt", |today, day| today > day)
        && holds("gte", |today, day| today >= day)
}

/// A factor is one number for everything, or one for each price.
fn scaled(factor: &Value, path: &[&str]) -> f64 {
    let mut factor = factor;
    for name in path {
        match factor.get(name) {
            _ if factor.is_number() => break,
            Some(inner) => factor = inner,
            None => return 1.0,
        }
    }
    let first = factor.as_object().and_then(|factors| factors.values().next());
    first.unwrap_or(factor).as_f64().unwrap_or(1.0)
}

/// Claude and GPT read far more than is good for the bill. Every step sends the whole conversation again, and beyond
/// these sizes it becomes much more expensive.
fn cap(model: &mut Model) {
    const CLAUDE: u64 = 432_000;
    static GPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|[/.])gpt-").unwrap());
    static CODEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gpt-(\d+)(?:\.(\d+))?-(sol|terra)\b").unwrap());
    let window = model.limit.window().unwrap_or(0);
    let family = model.family.as_deref().unwrap_or_default();
    if family.starts_with("claude") {
        if window > CLAUDE {
            model.limit.context = CLAUDE;
        }
        return;
    }
    let codex = CODEX.captures(model.name_there()).filter(|_| model.provider == "openai");
    let input = match codex {
        Some(found) => {
            let number = |index: usize| found.get(index).and_then(|found| found.as_str().parse().ok()).unwrap_or(0u32);
            Some(if (number(1), number(2)) >= (6, 1) { 500_000 } else { 272_000 })
        }
        None if family == "gpt" || family.starts_with("gpt-") || GPT.is_match(&model.id) => {
            let Some((base, tiers)) = model.cost.split_first() else { return };
            let dearer = |cost: &&Cost| {
                cost.input > base.input
                    || cost.output > base.output
                    || cost.cache.read > base.cache.read
                    || cost.cache.write > base.cache.write
            };
            tiers.iter().filter(dearer).filter_map(|cost| Some(cost.tier.as_ref()?.size() as u64)).min()
        }
        None => None,
    };
    let Some(input) = input.filter(|input| window > *input) else { return };
    let most = if model.limit.context == 0 { u64::MAX } else { model.limit.context };
    model.limit.context = most.min(input + model.limit.output);
    model.limit.input = Some(input);
}
