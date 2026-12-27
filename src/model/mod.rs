//! The models one can use, and how to reach them.

mod build;
mod catalog;
mod cloud;
pub mod failure;
mod feed;
pub mod info;
mod package;
mod shelf;
mod source;
mod variants;
mod workspace;

use std::fmt;
use std::time::Duration;

use opencode_ai as ai;

use crate::run::Estimate;
use crate::session::message::Reader;
use crate::session::{Model, Tokens};
pub use catalog::Catalog;
pub use feed::Models;
use info::{Capabilities, Cost, Limit, Tier};

/// Used when a model does not say how much it can write, and the most that is ever asked for.
const DEFAULT_OUTPUT: u64 = 32_000;
const MAX_OUTPUT: u64 = 256_000;
/// This much is asked for even when there seems to be no room.
const MIN_OUTPUT: u64 = 1024;

/// A model that is ready to be asked.
#[derive(Debug, Clone)]
pub struct Chosen {
    pub reference: Model,
    /// The account that pays, unless the key comes from somewhere else.
    pub account: Option<String>,
    pub name: String,
    /// It changes files with patches instead of single edits.
    pub patches: bool,
    pub handle: ai::Model,
    pub http: ai::HttpOptions,
    pub capabilities: Capabilities,
    /// How long the provider should remember the start of the conversation.
    pub cache: Option<Duration>,
    limit: Limit,
    costs: Vec<Cost>,
}

/// Why there is no model to ask.
#[derive(Debug, Clone, PartialEq)]
pub enum Missing {
    /// Nothing is configured at all.
    None,
    Model(Model),
    Variant(Model),
    Package {
        provider: String,
        package: String,
    },
    /// It is there, but something it needs is not.
    Unusable {
        model: Model,
        problem: String,
    },
}

impl fmt::Display for Missing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::None => write!(f, "No model is available. Add a provider with a model to the settings."),
            Self::Model(model) => write!(f, "Model unavailable: {}/{}", model.provider, model.id),
            Self::Variant(model) => {
                let variant = model.variant.as_deref().unwrap_or_default();
                write!(f, "Variant unavailable for {}/{}: {variant}", model.provider, model.id)
            }
            Self::Package { provider, package } => write!(f, "Provider {provider} needs {package}, which is unknown"),
            Self::Unusable { model, problem } => {
                write!(f, "Cannot initialize {}/{}: {problem}", model.provider, model.id)
            }
        }
    }
}

impl Chosen {
    /// Where requests go, as far as it matters for what is accepted there.
    pub fn route(&self) -> String {
        let Model { provider, id, .. } = &self.reference;
        format!("{provider}/{id}/{}", self.handle.base_url().unwrap_or_default())
    }

    /// This model as a reader of a conversation.
    pub fn reader(&self) -> Reader {
        Reader::Model { model: self.reference.clone(), account: self.account.clone() }
    }

    /// How much the model may write, as a request says it. OpenAI is not told, because it takes that from the budget of
    /// tokens for a minute.
    pub fn told(&self, most: u64) -> Option<u64> {
        (self.reference.provider != "openai").then_some(most)
    }

    /// How much the model can write at most.
    pub fn most_output(&self) -> u64 {
        if self.limit.output == 0 { DEFAULT_OUTPUT } else { self.limit.output }.min(MAX_OUTPUT)
    }

    /// How much the model may write after a request of this size. `margin` percent of what it can read are left alone.
    pub fn room(&self, size: Estimate, margin: u64) -> u64 {
        let most = self.most_output();
        if self.limit.context == 0 {
            return most;
        }
        let used = size.counted + (size.guessed * 115).div_ceil(100);
        let left = (self.limit.context * (100 - margin) / 100).saturating_sub(used);
        most.min(left.max(MIN_OUTPUT))
    }

    /// How much the model can read, if anybody knows.
    pub fn window(&self) -> Option<u64> {
        self.limit.window()
    }

    /// The tokens of a request and what they cost.
    pub fn bill(&self, usage: Option<&ai::Usage>) -> (Tokens, f64) {
        let Some(usage) = usage else { return Default::default() };
        let count = |tokens: Option<u64>| tokens.unwrap_or(0) as i64;
        let (read, write) = (count(usage.cache_read_input_tokens), count(usage.cache_write_input_tokens));
        let reasoning = count(usage.reasoning_tokens);
        let input = usage.non_cached_input_tokens.map_or(count(usage.input_tokens) - read - write, |new| new as i64);
        let tokens = Tokens {
            input: input.max(0),
            output: (count(usage.output_tokens) - reasoning).max(0),
            reasoning,
            cache: crate::session::Cache { read, write },
        };
        let cost = match &usage.cost {
            Some(cost) if cost.source == ai::UsageCostSource::Provider => cost.usd,
            _ => self.price(&tokens),
        };
        (tokens, cost)
    }

    fn price(&self, tokens: &Tokens) -> f64 {
        let context = tokens.input + tokens.cache.read + tokens.cache.write;
        let size = |cost: &&Cost| cost.tier.as_ref().map_or(-1, Tier::size);
        let Some(cost) = self.costs.iter().filter(|cost| context > size(cost)).max_by_key(size) else { return 0.0 };
        let sum = tokens.input as f64 * cost.input
            + (tokens.output + tokens.reasoning) as f64 * cost.output
            + tokens.cache.read as f64 * cost.cache.read
            + tokens.cache.write as f64 * cost.cache.write;
        sum / 1_000_000.0
    }
}
