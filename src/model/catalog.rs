//! The models one can use in a folder: what models.dev lists, changed by the settings, for the accounts that are there.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::info::{self, Activation, CacheCost, Capabilities, Cost, Fields, Overlay, Provider, Tier, Variant, merge};
use super::lists::{Api, Found, Listed, Place};
use super::shelf::{Models, Shelf};
use super::variants::{self, Reasoning};
use super::workspace::{OPENCODE, Offer};
use super::{Chosen, Missing, cloud, package};
use crate::account::method::{self, Method};
use crate::account::store::Secret;
use crate::account::{Accounts, Connection, Integration};
use crate::config::Entry;
use crate::session::Model;

/// Families that write titles well for little money.
const SMALL: [&str; 4] = ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"];

const OPENROUTER: &str = "openrouter";

/// Who knows models best: those who make them, and then those who have many. Most relays use the names of the latter.
const EXPERTS: [&str; 9] =
    ["openai", "anthropic", "google", "xai", "mistral", "deepseek", OPENROUTER, "opencode-go", "opencode"];
/// Other names for providers, as they come before the name of a model.
const OTHER_NAMES: [(&str, &str); 5] = [
    ("bedrock", "amazon-bedrock"),
    ("fireworks", "fireworks-ai"),
    ("gemini", "google"),
    ("opencode-zen", "opencode"),
    ("vertex", "google-vertex"),
];

/// These settings are about the provider and not its models.
const PROVIDERS_OWN: [&str; 5] = ["timeout", "headerTimeout", "chunkTimeout", "transport", "tls"];

/// What the settings say about a provider.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Wanted {
    /// The provider it is another name for.
    canonical: Option<String>,
    name: Option<String>,
    env: Option<Vec<String>>,
    package: Option<String>,
    compatibility: Option<Fields>,
    #[serde(flatten)]
    overlay: Overlay,
    /// It has the models that its address lists.
    discovery: Option<Discovery>,
    models: IndexMap<String, Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Discovery {
    /// Where the list is, if not at the usual place.
    path: Option<String>,
}

/// What they say about a model.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WantedModel {
    #[serde(rename = "modelID")]
    model: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    family: Option<String>,
    name: Option<String>,
    release_date: Option<String>,
    package: Option<String>,
    compatibility: Option<Fields>,
    #[serde(flatten)]
    overlay: Overlay,
    capabilities: Option<Abilities>,
    variants: Option<Vec<Variant>>,
    cost: Option<Costs>,
    disabled: Option<bool>,
    limit: Option<Limits>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Abilities {
    tools: Option<bool>,
    freeform: Option<Vec<String>>,
    input: Option<Vec<String>>,
    output: Option<Vec<String>>,
    temperature: Option<bool>,
    reasoning: Option<Reasoning>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct Limits {
    context: Option<u64>,
    input: Option<u64>,
    output: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum Costs {
    One(WantedCost),
    Many(Vec<WantedCost>),
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct WantedCost {
    tier: Option<Tier>,
    input: f64,
    output: f64,
    cache: CacheCost,
}

/// A provider with its models, ready for use.
pub struct Ready {
    pub provider: Provider,
    pub models: Models,
    connection: Option<Connection>,
}

pub struct Catalog {
    shelf: Arc<Shelf>,
    accounts: Accounts,
    offer: Arc<Offer>,
    /// The settings of all files, least important first.
    wanted: Vec<(String, Wanted)>,
    default: Option<Model>,
    /// The model of the session that was used last.
    recent: Option<Model>,
    home: PathBuf,
    ready: Mutex<HashMap<String, Option<Arc<Ready>>>>,
    pub(super) picky: Picky,
    /// What the addresses of `places` list.
    pub(super) listed: Listed,
}

/// Models that have refused thoughts with an empty signature.
pub(super) type Picky = Arc<Mutex<HashSet<String>>>;

impl Catalog {
    pub fn new(
        entries: &[Entry],
        shelf: Arc<Shelf>,
        accounts: Accounts,
        offer: Arc<Offer>,
        recent: Option<Model>,
        home: PathBuf,
    ) -> Self {
        let (mut wanted, mut default) = (vec![], offer.default.clone());
        for entry in entries {
            let Entry::Document { info, .. } = entry else { continue };
            for (id, value) in info.providers.iter().filter_map(Value::as_object).flatten() {
                match Wanted::deserialize(value) {
                    Ok(provider) => wanted.push((id.clone(), provider)),
                    Err(error) => tracing::warn!(provider = id, %error, "the settings of a provider do not fit"),
                }
            }
            if let Some(choice) = &info.model {
                let (id, provider) = (choice.model.clone(), choice.provider.clone());
                default = Some(Model { id, provider, variant: choice.variant.clone() });
            }
        }
        Self {
            shelf,
            accounts,
            offer,
            wanted,
            default,
            recent,
            home,
            ready: Mutex::default(),
            picky: Picky::default(),
            listed: Listed::default(),
        }
    }

    fn wanted(&self, id: &str) -> impl Iterator<Item = &Wanted> {
        self.wanted.iter().filter(move |(other, _)| other == id).map(|(_, wanted)| wanted)
    }

    /// Every provider one could have an account for.
    pub fn integrations(&self) -> Vec<Integration> {
        let known = self.shelf.heads.iter().filter(|head| !head.env.is_empty()).map(|head| head.id.as_str());
        let mut ids: Vec<_> = known.collect();
        for (id, _) in &self.wanted {
            if !ids.contains(&id.as_str()) {
                ids.push(id);
            }
        }
        ids.into_iter().filter_map(|id| self.integration(id)).collect()
    }

    pub fn integration(&self, id: &str) -> Option<Integration> {
        let head = self.shelf.head(id).filter(|head| !head.env.is_empty());
        if head.is_none() && self.wanted(id).next().is_none() {
            return None;
        }
        let mut methods = match head {
            Some(head) => {
                let mut settings = Map::new();
                for wanted in self.wanted(id).filter_map(|wanted| wanted.overlay.settings.as_ref()) {
                    merge(&mut settings, wanted);
                }
                method::of(id, &head.env, &settings, &self.home)
            }
            None => vec![Method::Key { label: Some("Manually enter API Key".to_owned()), form: None }],
        };
        if let Some(names) = self.wanted(id).filter_map(|wanted| wanted.env.clone()).last() {
            methods.retain(|method| !matches!(method, Method::Env { .. }));
            methods.push(Method::Env { names });
        }
        let named = self.wanted(id).filter_map(|wanted| wanted.name.clone()).filter(|name| !name.is_empty()).last();
        let name = named.or_else(|| head.map(|head| head.name.clone())).unwrap_or_else(|| id.to_owned());
        Some(Integration { id: id.to_owned(), name, metadata: None, methods })
    }

    /// The addresses that have to be asked for their models.
    pub(super) fn places(&self) -> Vec<Place> {
        let mut ids = vec![OPENROUTER];
        for (id, wanted) in &self.wanted {
            if wanted.discovery.is_some() && !ids.contains(&id.as_str()) {
                ids.push(id);
            }
        }
        ids.into_iter().filter_map(|id| self.place(id)).collect()
    }

    fn discovery(&self, id: &str) -> Option<&Discovery> {
        self.wanted(id).filter_map(|wanted| wanted.discovery.as_ref()).last()
    }

    fn place(&self, id: &str) -> Option<Place> {
        let connection = self.connection(id);
        let mut provider = self.original(id, connection.as_ref()).unwrap_or_default();
        for wanted in self.wanted(id) {
            provider.overlay.add(&wanted.overlay);
            provider.package = wanted.package.clone().unwrap_or(provider.package);
        }
        fill_address(&mut provider.overlay);
        let key = match connection.and_then(|connection| connection.secret()) {
            Some(Secret::Key { key, .. }) => Some(key),
            _ => provider.overlay.setting("apiKey").map(str::to_owned),
        };
        let base = provider.overlay.setting("baseURL")?.trim_end_matches('/');
        let url = match self.discovery(id) {
            Some(Discovery { path: Some(path) }) => {
                let base = reqwest::Url::parse(base).ok()?;
                // The key is for this address and no other.
                base.join(path).ok().filter(|url| url.origin() == base.origin())?.into()
            }
            Some(_) => Api::of(&provider.package).list(base),
            // Without an account OpenRouter has nothing special to say.
            None => key.as_ref().map(|_| format!("{base}/models/user?output_modalities=all"))?,
        };
        let headers = provider.overlay.headers.unwrap_or_default();
        Some(Place { provider: id.to_owned(), url, api: Api::of(&provider.package), key, headers })
    }

    /// The account of `provider` that is in use.
    fn connection(&self, id: &str) -> Option<Connection> {
        if self.offer.has(id) {
            return self.offer.connection.clone();
        }
        self.integration(id)?.connections(&self.accounts).into_iter().next()
    }

    /// A provider, if it can be used.
    pub fn provider(&self, id: &str) -> Option<Arc<Ready>> {
        self.is_usable(id).then(|| self.known(id)).flatten()
    }

    /// A provider, whether or not it can be used.
    pub fn known(&self, id: &str) -> Option<Arc<Ready>> {
        if let Some(known) = self.ready.lock().unwrap().get(id) {
            return known.clone();
        }
        let ready = self.build(id).map(Arc::new);
        self.ready.lock().unwrap().insert(id.to_owned(), ready.clone());
        ready
    }

    /// The providers one can use.
    pub fn providers(&self) -> Vec<Arc<Ready>> {
        let mut ids: Vec<_> = self.shelf.heads.iter().map(|head| head.id.as_str()).collect();
        for (id, _) in self.offer.providers.iter().chain(&self.wanted) {
            if !ids.contains(&id.as_str()) {
                ids.push(id);
            }
        }
        ids.into_iter().filter_map(|id| self.provider(id)).collect()
    }

    /// A provider the way models.dev knows it.
    fn original(&self, id: &str, connection: Option<&Connection>) -> Option<Provider> {
        let mut provider = self.shelf.head(id)?.provider();
        cloud::complete(&mut provider, connection);
        Some(provider)
    }

    /// Whether there is an account for it, or none is needed.
    fn is_usable(&self, id: &str) -> bool {
        if self.offer.has(id) || self.wanted(id).next().is_some() {
            return true;
        }
        let Some(head) = self.shelf.head(id) else { return false };
        let connection = self.connection(id);
        let is_enabled = || self.original(id, None).is_some_and(|one| one.activation == Activation::Enabled);
        head.env.is_empty() || connection.is_some() || is_enabled()
    }

    fn build(&self, id: &str) -> Option<Ready> {
        let connection = self.connection(id);
        let original = self.original(id, connection.as_ref());
        let is_wanted = self.offer.has(id) || self.wanted(id).next().is_some();
        if !is_wanted && original.is_none() {
            return None;
        }
        let mut provider =
            original.unwrap_or_else(|| Provider { id: id.to_owned(), name: id.to_owned(), ..Provider::default() });
        let mut models = self.shelf.models(id).as_ref().clone();
        for (_, offered) in self.offer.providers.iter().filter(|(other, _)| other == id) {
            self.apply(offered, &mut provider, &mut models);
            provider.integration = Some(OPENCODE.to_owned());
        }
        for wanted in self.wanted(id) {
            self.apply(wanted, &mut provider, &mut models);
        }
        models.retain(|_, model| model.is_chat());
        if self.discovery(id).is_none()
            && let Some(allowed) = self.listed.get(id)
        {
            // Not every account may use every model. Those that the user has described stay.
            let allowed: HashSet<_> = allowed.iter().map(|found| found.id.as_str()).collect();
            let is_named = |model: &str| self.wanted(id).any(|wanted| wanted.models.contains_key(model));
            models.retain(|id, model| allowed.contains(model.name_there()) || is_named(id));
        }
        for model in models.values_mut() {
            cloud::explain_cache(model);
            inherit(&provider, model);
            fill_address(&mut model.overlay);
        }
        fill_address(&mut provider.overlay);
        // Some packages only exist for the original.
        models.retain(|_, model| model.package.as_deref().is_some_and(|name| package::Package::find(name).is_some()));
        Some(Ready { provider, models, connection })
    }

    /// Changes a provider the way one file wants it.
    fn apply(&self, wanted: &Wanted, provider: &mut Provider, models: &mut Models) {
        let source = wanted.canonical.as_ref().or(provider.canonical.as_ref()).cloned();
        let changed = wanted.canonical.is_some() && wanted.canonical != provider.canonical;
        let bases = source.as_ref().map(|source| self.shelf.models(source));
        if let Some(original) = source.as_ref().filter(|_| changed).and_then(|source| self.original(source, None)) {
            let (id, integration) = (provider.id.clone(), provider.integration.clone());
            *provider = Provider { id, integration, ..original };
        }
        provider.activation = Activation::Enabled;
        provider.canonical = wanted.canonical.clone().or(provider.canonical.take());
        if let Some(name) = wanted.name.clone().filter(|name| !name.is_empty()) {
            provider.name = name;
        }
        if let Some(name) = &wanted.package {
            provider.package = name.clone();
        }
        if let Some(compatibility) = &wanted.compatibility {
            provider.compatibility.get_or_insert_default().extend(compatibility.clone());
        }
        provider.overlay.add(&wanted.overlay);
        let named = provider.canonical.as_ref().unwrap_or(&provider.id).clone();
        let given = std::mem::take(&mut provider.package);
        provider.package = rewrite(&given, &named, None, &mut provider.overlay);

        let has_base = wanted.overlay.setting("baseURL").is_some();
        if has_base {
            let settings = models.values_mut().filter_map(|model| model.overlay.settings.as_mut());
            settings.for_each(|settings| drop(settings.shift_remove("baseURL")));
        }
        if wanted.discovery.is_some() {
            for found in self.listed.get(&provider.id).iter().flat_map(|found| found.iter()) {
                models.entry(found.id.clone()).or_insert_with(|| self.found(found, provider));
            }
        }
        for (id, value) in &wanted.models {
            let change = match WantedModel::deserialize(value) {
                Ok(change) => change,
                Err(error) => {
                    tracing::warn!(provider = provider.id, model = id, %error, "the settings of a model do not fit");
                    continue;
                }
            };
            let find = |id: &str| match &bases {
                Some(bases) => bases.get(id).cloned(),
                None => models.get(id).cloned(),
            };
            let base = change.model.as_deref().and_then(find).or_else(|| find(id));
            let model = match models.get(id).filter(|_| !changed) {
                Some(model) => model.clone(),
                None => {
                    let mut model = base.clone().unwrap_or_else(|| {
                        let own = self.shelf.head(&provider.id).is_none() && source.is_none();
                        let described = || self.described(change.model.as_deref().unwrap_or(id), provider);
                        own.then(described).flatten().unwrap_or_else(|| info::Model::new(&provider.id, id))
                    });
                    (model.id, model.provider) = (id.clone(), provider.id.clone());
                    if wanted.package.is_some() {
                        model.package = None;
                    }
                    if let Some(settings) = model.overlay.settings.as_mut().filter(|_| has_base) {
                        settings.shift_remove("baseURL");
                    }
                    model
                }
            };
            models.insert(id.clone(), change.apply(model, base.as_ref(), provider));
        }
    }

    /// A model that an address lists, with what others know about it where the list says nothing.
    fn found(&self, found: &Found, provider: &Provider) -> info::Model {
        let mut model = self.described(&found.id, provider).unwrap_or_else(|| {
            let mut model = info::Model::new(&provider.id, &found.id);
            // One that cannot see must never get an image.
            model.capabilities.input = vec!["text".to_owned()];
            model
        });
        model.name = found.name.clone().unwrap_or(model.name);
        model.capabilities.input = found.input.clone().unwrap_or(model.capabilities.input);
        model.limit.context = found.context.unwrap_or(model.limit.context);
        model.limit.output = found.output.unwrap_or(model.limit.output);
        model
    }

    /// A model of an address that models.dev does not know, the way it is elsewhere.
    fn described(&self, id: &str, provider: &Provider) -> Option<info::Model> {
        let (prefix, bare) = id.split_once('/').map_or((None, id), |(prefix, bare)| (Some(prefix), bare));
        let own = prefix.map(|prefix| {
            OTHER_NAMES.iter().find(|(other, _)| *other == prefix).map_or(prefix, |(_, provider)| *provider)
        });
        let mut places = own.into_iter().chain(EXPERTS).flat_map(|by| [(by, id), (by, bare)]);
        let known = places.find_map(|(by, id)| self.shelf.models(by).get(id).cloned())?;

        let mut model = info::Model::new(&provider.id, id);
        (model.name, model.family, model.time, model.status) = (known.name, known.family, known.time, known.status);
        // The price may be another one.
        model.limit = known.limit;
        model.capabilities = Capabilities { freeform: None, ..known.capabilities };
        model.capabilities.output = vec!["text".to_owned()];
        if Api::of(&provider.package) == Api::ChatCompletions {
            model.capabilities.input.retain(|kind| ["text", "image"].contains(&kind.as_str()));
        }
        model.variants = variants::of(&model, &provider.package, &Reasoning::like(&known.variants));
        Some(model)
    }

    /// All models one can use, the newest first.
    pub fn models(&self) -> Vec<info::Model> {
        let ready = self.providers();
        let models = ready.iter().flat_map(|ready| ready.models.values());
        let mut models: Vec<_> = models.filter(|model| model.enabled).cloned().collect();
        models.sort_by_key(|model| std::cmp::Reverse(model.time.released));
        models
    }

    /// The model for those who do not choose one.
    pub fn usual(&self) -> Option<info::Model> {
        let named = [&self.default, &self.recent].into_iter().flatten();
        let named = named.filter_map(|model| self.model(&model.provider, &model.id)).next();
        named.or_else(|| self.models().into_iter().find(info::Model::knows_text))
    }

    /// The model `wanted`, or the usual one.
    pub fn choose(&self, wanted: Option<&Model>) -> Result<Chosen, Missing> {
        match wanted {
            Some(model) => self.find(model),
            None => {
                let model = self.usual().ok_or(Missing::None)?;
                self.find(&Model { id: model.id, provider: model.provider, variant: None })
            }
        }
    }

    /// Reads `provider/model` or `provider/model#variant`, as a model writes it.
    pub fn named(&self, text: &str) -> Result<Model, String> {
        let wrong =
            || format!("Invalid model \"{text}\". Use \"providerID/modelID\" or \"providerID/modelID#variant\".");
        let (path, variant) = text.split_once('#').map_or((text, None), |(path, variant)| (path, Some(variant)));
        let (provider, id) = path.split_once('/').ok_or_else(wrong)?;
        if provider.is_empty() || id.is_empty() || variant == Some("") {
            return Err(wrong());
        }
        let Some(found) = self.model(provider, id) else {
            return Err(format!("Model \"{path}\" is not available. Use the models tool to see what is available."));
        };
        let known: Vec<_> = found.variants.into_iter().map(|variant| variant.id).collect();
        match variant {
            Some(_) if known.is_empty() => {
                return Err(format!("Model \"{path}\" has no variants. Omit the variant."));
            }
            Some(variant) if !known.iter().any(|id| id == variant) => {
                let known = known.join(", ");
                return Err(format!("Variant \"{variant}\" is not available for \"{path}\". Available: {known}."));
            }
            _ => {}
        }
        Ok(Model { id: id.to_owned(), provider: provider.to_owned(), variant: variant.map(str::to_owned) })
    }

    fn model(&self, provider: &str, id: &str) -> Option<info::Model> {
        self.provider(provider)?.models.get(id).filter(|model| model.enabled).cloned()
    }

    /// `model` without much thinking, if it has not been told how much.
    pub fn brief(&self, model: &Model) -> Model {
        let least = || {
            let found = self.model(&model.provider, &model.id)?;
            ["none", "minimal", "low"].into_iter().find(|id| found.variants.iter().any(|one| one.id == *id))
        };
        let variant = model.variant.clone().or_else(|| least().map(str::to_owned));
        Model { variant, ..model.clone() }
    }

    /// A cheaper model of the same provider, or the same one with less thinking.
    pub fn cheaper(&self, model: &Model) -> Option<Model> {
        let ready = self.provider(&model.provider)?;
        let mut models: Vec<_> = ready.models.values().filter(|model| model.enabled).collect();
        models.sort_by_key(|model| std::cmp::Reverse(model.time.released));
        let fits = |model: &info::Model, family: &str| {
            let text = |kinds: &[String]| kinds.iter().any(|kind| kind.starts_with("text"));
            model.family.as_deref() == Some(family)
                && model.status == info::Status::Active
                && text(&model.capabilities.input)
                && text(&model.capabilities.output)
        };
        let small = SMALL.iter().find_map(|family| models.iter().find(|model| fits(model, family)));
        if let Some(small) = small {
            return Some(self.brief(&Model { id: small.id.clone(), provider: small.provider.clone(), variant: None }));
        }
        // "low" may make a model think that usually does not.
        let variants = &ready.models.get(&model.id)?.variants;
        let rank = |id: &str| variants.iter().position(|variant| variant.id == id);
        let now = model.variant.as_deref().and_then(rank);
        let less = |id: &&str| rank(id).is_some_and(|rank| *id != "low" || now.is_some_and(|now| rank < now));
        let variant = ["none", "minimal", "low"].into_iter().find(less)?;
        Some(Model { variant: Some(variant.to_owned()), ..model.clone() })
    }

    fn find(&self, wanted: &Model) -> Result<Chosen, Missing> {
        let missing = || Missing::Model(wanted.clone());
        let ready = self.provider(&wanted.provider).ok_or_else(missing)?;
        let model = ready.models.get(&wanted.id).filter(|model| model.enabled).ok_or_else(missing)?;
        let mut overlay = model.overlay.clone();
        if let Some(id) = wanted.variant.as_deref().filter(|id| *id != "default") {
            let variant = model.variants.iter().find(|variant| variant.id == id);
            overlay.add(&variant.ok_or_else(|| Missing::Variant(wanted.clone()))?.overlay);
        }
        let secret = ready.connection.as_ref().and_then(Connection::secret);
        let account = match &ready.connection {
            Some(Connection::Account(credential)) => Some(credential.id.clone()),
            _ => None,
        };
        let build = |model| super::build::build(wanted, &ready.provider, model, overlay.clone(), secret.clone());
        let mut chosen = build(model)?;
        let is_open = chosen.handle.compatibility().require_signature.is_none();
        if is_open && self.picky.lock().unwrap().contains(&chosen.route()) {
            let mut model = model.clone();
            model.compatibility.get_or_insert_default().insert("requireSignature".to_owned(), true.into());
            chosen = build(&model)?;
        }
        Ok(Chosen { account, ..chosen })
    }

    /// From now on, `model` gets to see only thoughts that are signed.
    pub fn require_signatures(&self, model: &Chosen) {
        self.picky.lock().unwrap().insert(model.route());
    }
}

impl WantedModel {
    fn apply(self, mut model: info::Model, base: Option<&info::Model>, provider: &Provider) -> info::Model {
        let had_variants = !model.variants.is_empty();
        let is_known = base.is_some();
        model.kind = self.kind.or(model.kind);
        model.family = self.family.or(model.family);
        model.name = self.name.filter(|name| !name.is_empty()).unwrap_or(model.name);
        model.model = self.model.or(model.model);
        if let Some(date) = self.release_date {
            let full = if date.len() == 7 { format!("{date}-01") } else { date };
            let day = chrono::NaiveDate::parse_from_str(&full, "%Y-%m-%d");
            model.time.released = day.map_or(0, |day| day.and_time(Default::default()).and_utc().timestamp_millis());
        }
        if let Some(compatibility) = self.compatibility {
            model.compatibility.get_or_insert_default().extend(compatibility);
        }
        model.package = self.package.or(model.package);
        model.overlay.add(&self.overlay);
        let reasoning = self.capabilities.as_ref().and_then(|abilities| abilities.reasoning.clone());
        if let Some(abilities) = self.capabilities {
            let known = &mut model.capabilities;
            known.tools = abilities.tools.unwrap_or(known.tools);
            known.freeform = abilities.freeform.or(known.freeform.take());
            known.input = abilities.input.unwrap_or(std::mem::take(&mut known.input));
            known.output = abilities.output.unwrap_or(std::mem::take(&mut known.output));
            known.temperature = abilities.temperature.or(known.temperature);
        }
        if let Some(limit) = self.limit {
            model.limit.context = limit.context.unwrap_or(model.limit.context);
            model.limit.input = limit.input.or(model.limit.input);
            model.limit.output = limit.output.unwrap_or(model.limit.output);
        }
        let named = provider.canonical.as_ref().unwrap_or(&provider.id);
        let id = model.name_there().to_owned();
        if let Some(given) = model.package.take() {
            model.package = Some(rewrite(&given, named, Some(&id), &mut model.overlay));
        }

        let package = model.package.clone().unwrap_or_else(|| provider.package.clone());
        let moved = base.is_some_and(|base| {
            !base.variants.is_empty() && *base.package.as_ref().unwrap_or(&provider.package) != package
        });
        if let Some(reasoning) = &reasoning {
            model.variants = variants::of(&model, &package, reasoning);
        } else if self.variants.is_none() && (!is_known && !had_variants || moved) {
            model.variants = variants::of(&model, &package, &Reasoning::unknown());
        }
        for variant in self.variants.into_iter().flatten() {
            match model.variants.iter_mut().find(|known| known.id == variant.id) {
                Some(known) => known.overlay.add(&variant.overlay),
                None => model.variants.push(variant),
            }
        }
        if let Some(costs) = self.cost {
            let costs = match costs {
                Costs::One(cost) => vec![cost],
                Costs::Many(costs) => costs,
            };
            let cost =
                |cost: WantedCost| Cost { tier: cost.tier, input: cost.input, output: cost.output, cache: cost.cache };
            model.cost = costs.into_iter().map(cost).collect();
        }
        if let Some(disabled) = self.disabled {
            model.enabled = !disabled;
        }
        model
    }
}

/// Uses this server's name for a package, and puts settings with an old place where they belong now.
fn rewrite(given: &str, provider: &str, model: Option<&str>, overlay: &mut Overlay) -> String {
    let name = package::name(given, provider, model);
    let mut moved = Overlay::default();
    if let Some(settings) = &mut overlay.settings {
        let mut take = |key: &str| settings.shift_remove(key);
        moved.headers = take("headers").and_then(|headers| serde_json::from_value(headers).ok());
        if let Some(Value::Object(body)) = take("extraBody") {
            moved.body = Some(body);
        }
        if name != given && name == "@opencode/ai/providers/openai-compatible" {
            settings.insert("provider".to_owned(), provider.into());
        }
    }
    let given = overlay.clone();
    overlay.add(&moved);
    overlay.add(&Overlay { settings: None, ..given });
    name
}

/// Puts what is known into the address. If something is missing, whoever asks the model is told.
fn fill_address(overlay: &mut Overlay) {
    if let Some(full) = overlay.setting("baseURL").and_then(|base| cloud::address(base, overlay).ok()) {
        overlay.set("baseURL", full);
    }
}

/// Adds to a model what holds for all of its provider.
fn inherit(provider: &Provider, model: &mut info::Model) {
    let mut overlay = provider.overlay.clone();
    if let Some(settings) = &mut overlay.settings {
        PROVIDERS_OWN.iter().for_each(|key| drop(settings.shift_remove(*key)));
    }
    let own = std::mem::take(&mut model.overlay);
    overlay.add(&own);
    model.overlay = overlay;
    if let Some(general) = &provider.compatibility {
        let own = model.compatibility.replace(general.clone()).unwrap_or_default();
        model.compatibility.get_or_insert_default().extend(own);
    }
    model.canonical = provider.canonical.clone();
    model.package.get_or_insert_with(|| provider.package.clone());
}
