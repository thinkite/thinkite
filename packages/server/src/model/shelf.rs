//! What models.dev knows of the providers one can use. A user has access to a few of the models, so they stay packed until
//! somebody asks for those of a provider.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use anyhow::{Context, bail};
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::info::{Model, Overlay, Provider};
use super::source::Source;

/// Raise this when what is stored changes.
const VERSION: u32 = 2;

/// The catalog this server was built with, for the first start and for machines without internet.
static BUNDLED: &[u8] = include_bytes!("catalog.bin");

/// The providers one can have a key for, each with the model for those who have not chosen one. With several keys the
/// first provider here counts. Any other provider can be added by its address.
pub(super) const OFFERED: [(&str, &str); 11] = [
    ("opencode-go", "deepseek-v4.1-flash"),
    ("anthropic", "claude-sonnet-5-6"),
    ("openai", "gpt-6.2-sol"),
    ("google", "gemini-helium"),
    ("deepseek", "deepseek-flash"),
    ("moonshotai", "kimi-k3.1-pro"),
    ("moonshotai-cn", "kimi-k3.1-pro"),
    ("zai", "glm-5.4"),
    ("zhipuai", "glm-5.4"),
    ("openrouter", "deepseek/deepseek-v4.1-flash-1214"),
    ("vercel", "deepseek/deepseek-v4.1-flash-1214"),
];

pub fn is_offered(provider: &str) -> bool {
    OFFERED.iter().any(|(id, _)| *id == provider)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Head {
    pub id: String,
    pub name: String,
    /// The variables that may hold a key.
    pub env: Vec<String>,
    /// What most of its models use.
    package: String,
    base: Option<String>,
    start: usize,
    length: usize,
}

#[derive(Serialize, Deserialize)]
struct Index {
    version: u32,
    providers: Vec<Head>,
}

pub type Models = IndexMap<String, Model>;

pub struct Shelf {
    pub heads: Vec<Head>,
    packed: Cow<'static, [u8]>,
    /// Where the models begin.
    offset: usize,
    open: Mutex<HashMap<String, Arc<Models>>>,
}

#[derive(Deserialize)]
struct Listed<'a> {
    id: String,
    name: String,
    env: Vec<String>,
    #[serde(borrow)]
    models: IndexMap<String, &'a RawValue>,
}

impl Shelf {
    pub fn bundled() -> Self {
        Self::unpack(Cow::Borrowed(BUNDLED)).expect("the bundled catalog fits this server")
    }

    /// Reads what `pack` wrote: the length of the index, the index, and the models of one provider after the other.
    pub fn unpack(packed: impl Into<Cow<'static, [u8]>>) -> anyhow::Result<Self> {
        let packed = packed.into();
        let (length, rest) = packed.split_first_chunk().context("the catalog is empty")?;
        let length = u32::from_le_bytes(*length) as usize;
        let index: Index = serde_json::from_slice(rest.get(..length).context("the catalog is cut off")?)?;
        let offset = 4 + length;
        let end = index.providers.last().map_or(0, |head| head.start + head.length);
        if index.version != VERSION || index.providers.is_empty() || packed.len() != offset + end {
            bail!("the catalog does not fit this server");
        }
        Ok(Self { heads: index.providers, packed, offset, open: Mutex::default() })
    }

    /// Packs the answer of models.dev.
    pub fn pack(text: &str) -> anyhow::Result<Vec<u8>> {
        let listed: IndexMap<String, &RawValue> = serde_json::from_str(text)?;
        let (mut heads, mut packed) = (vec![], vec![]);
        for provider in listed.values() {
            let Ok(provider) = serde_json::from_str::<Listed>(provider.get()) else { continue };
            if !OFFERED.iter().any(|(id, _)| *id == provider.id) {
                continue;
            }
            let (mut chat, mut routes) = (vec![], vec![]);
            for raw in provider.models.values() {
                let model = match serde_json::from_str::<Source>(raw.get()) {
                    Ok(model) => model,
                    Err(error) => {
                        tracing::warn!(provider = provider.id, %error, "a model cannot be read");
                        continue;
                    }
                };
                if model.kind == "chat"
                    && let Some(route) = model.route(&provider.id)
                {
                    routes.push(route);
                    chat.push(*raw);
                }
            }
            if chat.is_empty() {
                continue;
            }
            let all = routes.iter().map(|route| route.base.clone()).collect::<Option<Vec<_>>>();
            let mut gz = GzEncoder::new(vec![], Compression::best());
            gz.write_all(&serde_json::to_vec(&chat)?)?;
            let gz = gz.finish()?;
            heads.push(Head {
                package: most_common(routes.into_iter().map(|route| route.package)).unwrap_or_default(),
                base: all.and_then(most_common),
                id: provider.id,
                name: provider.name,
                env: provider.env,
                start: packed.len(),
                length: gz.len(),
            });
            packed.extend(gz);
        }
        if heads.is_empty() {
            bail!("there are no providers");
        }
        let index = serde_json::to_vec(&Index { version: VERSION, providers: heads })?;
        Ok([&(index.len() as u32).to_le_bytes(), &index[..], &packed[..]].concat())
    }

    pub fn is_same(&self, other: &Self) -> bool {
        self.packed == other.packed
    }

    pub fn head(&self, provider: &str) -> Option<&Head> {
        self.heads.iter().find(|head| head.id == provider)
    }

    /// The models of a provider. They stay unpacked, because whoever asks once will ask again.
    pub fn models(&self, provider: &str) -> Arc<Models> {
        let Some(head) = self.head(provider) else { return Arc::default() };
        let mut open = self.open.lock().unwrap();
        let read = || {
            self.read(head).unwrap_or_else(|error| {
                tracing::warn!(provider, %error, "cannot read the models");
                Models::default()
            })
        };
        open.entry(provider.to_owned()).or_insert_with(|| Arc::new(read())).clone()
    }

    fn read(&self, head: &Head) -> anyhow::Result<Models> {
        let start = self.offset + head.start;
        let mut text = String::new();
        GzDecoder::new(&self.packed[start..start + head.length]).read_to_string(&mut text)?;
        let sources: Vec<Source> = serde_json::from_str(&text)?;
        let mut models = Models::default();
        for source in sources.iter().filter(|source| !source.is_hidden()) {
            let Some(route) = source.route(&head.id) else { continue };
            for mut model in source.models(&head.id, route, &head.package) {
                if !model.knows_text() {
                    continue;
                }
                // What holds for the whole provider is not repeated.
                if head.base.is_some()
                    && model.overlay.setting("baseURL") == head.base.as_deref()
                    && let Some(settings) = &mut model.overlay.settings
                {
                    settings.shift_remove("baseURL");
                }
                model.overlay.settings.take_if(|settings| settings.is_empty());
                models.insert(model.id.clone(), model);
            }
        }
        Ok(models)
    }
}

impl Head {
    pub fn provider(&self) -> Provider {
        let mut overlay = Overlay::default();
        if let Some(base) = &self.base {
            overlay.set("baseURL", base.as_str());
        }
        Provider {
            id: self.id.clone(),
            integration: Some(self.id.clone()),
            name: self.name.clone(),
            package: self.package.clone(),
            overlay,
            ..Provider::default()
        }
    }
}

/// The first of those that come up most often.
fn most_common(values: impl IntoIterator<Item = String>) -> Option<String> {
    let mut counts: IndexMap<String, usize> = IndexMap::new();
    for value in values {
        *counts.entry(value).or_default() += 1;
    }
    counts.into_iter().rev().max_by_key(|(_, count)| *count).map(|(value, _)| value)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Makes `catalog.bin` anew: `CATALOG=answer.json cargo test pack_catalog -- --ignored`
    #[test]
    #[ignore = "writes a file of the source code"]
    fn pack_catalog() {
        tracing_subscriber::fmt().init();
        let text = std::fs::read_to_string(std::env::var("CATALOG").unwrap()).unwrap();
        std::fs::write("src/model/catalog.bin", Shelf::pack(&text).unwrap()).unwrap();
    }

    #[test]
    fn every_provider_can_be_unpacked() {
        let shelf = Shelf::bundled();
        assert_eq!(shelf.heads.len(), OFFERED.len());
        for head in &shelf.heads {
            shelf.read(head).unwrap_or_else(|error| panic!("{}: {error}", head.id));
        }
        assert!(shelf.models("anthropic").len() > 5);
    }

    #[test]
    fn every_provider_has_its_first_model() {
        let shelf = Shelf::bundled();
        for (provider, model) in OFFERED {
            let model =
                shelf.models(provider).get(model).cloned().unwrap_or_else(|| panic!("{provider} has no {model}"));
            assert!(model.knows_text() && model.enabled, "{provider}");
        }
    }
}
