//! The parts of the SDK that talk to a provider, by the names that the settings and the catalog use for them.

use opencode_ai as ai;
use opencode_ai::ProviderOptions;
use opencode_ai::providers as sdk;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::info::Fields;

const HOME: &str = "@opencode/ai/providers/";
const VERCEL: &str = "aisdk:";

pub struct Package {
    /// The rest of the name.
    pub path: &'static str,
    pub provider: &'static str,
    /// The kind of API it speaks.
    pub api: &'static str,
}

const fn package(path: &'static str, provider: &'static str, api: &'static str) -> Package {
    Package { path, provider, api }
}

const CHAT: &str = "chat-completions";
const RESPONSES: &str = "responses";
const MESSAGES: &str = "messages";

static PACKAGES: &[Package] = &[
    package("anthropic", "anthropic", MESSAGES),
    package("anthropic-compatible", "anthropic-compatible", MESSAGES),
    package("deepseek", "deepseek", CHAT),
    package("google", "google", "generate-content"),
    package("google/interactions", "google", "interactions"),
    package("moonshot/chat", "moonshotai", CHAT),
    package("openai", "openai", RESPONSES),
    package("openai/chat", "openai", CHAT),
    package("openai/responses", "openai", RESPONSES),
    package("openai-compatible", "openai-compatible", CHAT),
    package("openai-compatible/responses", "openai-compatible", RESPONSES),
    package("openrouter", "openrouter", CHAT),
    package("vercel-ai-gateway", "vercel-ai-gateway", MESSAGES),
    package("zai/chat", "zai", CHAT),
];

/// Which package stands in for one of the AI SDK of Vercel.
fn instead_of(npm: &str, provider: &str) -> Option<String> {
    let path = match (npm, provider) {
        ("@ai-sdk/openai-compatible", "deepseek") => "deepseek",
        ("@ai-sdk/openai-compatible", "moonshotai" | "moonshotai-cn") => "moonshot/chat",
        ("@ai-sdk/openai-compatible", "zai" | "zhipuai") => "zai/chat",
        ("@ai-sdk/gateway", _) => "vercel-ai-gateway",
        ("@openrouter/ai-sdk-provider", _) => "openrouter",
        _ => npm.strip_prefix("@ai-sdk/")?,
    };
    PACKAGES.iter().any(|package| package.path == path).then(|| format!("{HOME}{path}"))
}

/// The name this server uses for a package. A name it does not know stays as it is.
pub fn name(given: &str, provider: &str) -> String {
    let npm = given.strip_prefix(VERCEL).unwrap_or(given);
    let npm = npm.replacen("@opencode-ai/ai/", "@opencode/ai/", 1);
    match npm.starts_with(HOME) {
        true => npm,
        false => instead_of(&npm, provider).unwrap_or_else(|| given.to_owned()),
    }
}

impl Package {
    pub fn find(name: &str) -> Option<&'static Self> {
        let path = name.strip_prefix(HOME)?;
        PACKAGES.iter().find(|package| package.path == path)
    }

    /// The part of the SDK for this package. `base` is where it goes, if not to the usual place.
    pub fn open(&self, id: &str, base: Option<&str>) -> ai::Provider {
        let provider = match self.provider {
            "anthropic" => sdk::anthropic::Anthropic::from_env().into_provider(),
            "anthropic-compatible" => {
                sdk::anthropic_compatible::AnthropicCompatible::with_id(id, base.unwrap_or_default()).into_provider()
            }
            "deepseek" => sdk::deepseek::DeepSeek::from_env().into_provider(),
            "google" => sdk::google::Google::from_env().into_provider(),
            "moonshotai" => sdk::moonshot::Moonshot::from_env().into_provider(),
            "openai" => sdk::openai::OpenAi::from_env().into_provider(),
            "openrouter" => sdk::openrouter::OpenRouter::from_env().into_provider(),
            "vercel-ai-gateway" => sdk::vercel_ai_gateway::VercelAiGateway::from_env().into_provider(),
            "zai" => sdk::zai::Zai::from_env().into_provider(),
            _ => sdk::openai_compatible::OpenAiCompatible::with_id(id, base.unwrap_or_default()).into_provider(),
        };
        match base {
            Some(base) => provider.base_url(base),
            None => provider,
        }
    }

    /// Turns settings into options of a request. What the SDK has no option for goes into the body as it is.
    pub fn options(&self, settings: Fields) -> (Option<ProviderOptions>, Fields) {
        match (self.provider, self.api) {
            (_, MESSAGES) => fit::<sdk::anthropic::AnthropicOptions>(snake(settings)),
            ("moonshotai", CHAT) => fit::<ai::schema::provider_options::MoonshotChatOptions>(settings),
            ("openrouter", _) => fit::<ai::schema::provider_options::OpenRouterOptions>(settings),
            ("zai", CHAT) => fit::<ai::schema::provider_options::ZaiChatOptions>(settings),
            (_, "generate-content") => fit::<sdk::google::GeminiOptions>(settings),
            (_, "interactions") => fit::<sdk::google::GoogleInteractionsOptions>(settings),
            (_, RESPONSES) => fit::<sdk::openai::OpenAiResponsesOptions>(settings),
            _ => fit::<ai::schema::provider_options::OpenAiChatOptions>(settings),
        }
    }
}

/// Puts every field into `T` that belongs there, and gives back the rest.
fn fit<T: DeserializeOwned + Default + PartialEq + Into<ProviderOptions>>(
    settings: Fields,
) -> (Option<ProviderOptions>, Fields) {
    let read = |fields: Fields| serde_json::from_value::<T>(Value::Object(fields)).ok();
    // A field that does not belong to `T` changes nothing.
    let belongs = |key: &str, value: &Value| {
        read(Map::from_iter([(key.to_owned(), value.clone())])).is_some_and(|options| options != T::default())
    };
    let (known, rest): (Fields, Fields) = settings.into_iter().partition(|(key, value)| belongs(key, value));
    (read(known).filter(|options| *options != T::default()).map(Into::into), rest)
}

/// `budgetTokens` becomes `budget_tokens`.
fn snake(fields: Fields) -> Fields {
    let name = |key: &str| {
        let mut name = String::with_capacity(key.len() + 4);
        for letter in key.chars() {
            if letter.is_ascii_uppercase() {
                name.push('_');
            }
            name.push(letter.to_ascii_lowercase());
        }
        name
    };
    let change = |(key, value): (String, Value)| {
        let value = match value {
            Value::Object(inner) => Value::Object(snake(inner)),
            value => value,
        };
        (if key == "contextManagement" { key } else { name(&key) }, value)
    };
    fields.into_iter().map(change).collect()
}
