//! Turns a model of the catalog into one of the SDK that can be asked.

use std::sync::LazyLock;
use std::time::Duration;

use opencode_ai as ai;
use opencode_ai::schema::options::{
    CacheTarget, ExplicitCacheCapability, FreeformFormat, RequestEncoding, Timeout, TimeoutConfig, ToolCapabilities,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::info::{self, Fields, Overlay, Provider};
use super::package::Package;
use super::{Chosen, Missing};
use crate::account::chatgpt;
use crate::account::store::Secret;
use crate::session::Model;

/// Models of these families may not say anything for minutes before they answer.
const SLOW: [&str; 2] = ["gemini", "deepseek"];
const SLOW_START: Duration = Duration::from_secs(600);

/// Settings that are for this server or the connection. None of them belongs into a request.
const NOT_SENT: [&str; 24] = [
    "accessToken",
    "apiKey",
    "auth",
    "authToken",
    "baseURL",
    "cache",
    "chunkTimeout",
    "compaction",
    "encoding",
    "extraBody",
    "forceReasoning",
    "headerTimeout",
    "headers",
    "includeUsage",
    "logitBias",
    "name",
    "provider",
    "sendReasoning",
    "strictJsonSchema",
    "structuredOutputs",
    "supportsStructuredOutputs",
    "systemMessageMode",
    "timeout",
    "tls",
];

pub fn build(
    wanted: &Model,
    provider: &Provider,
    model: &info::Model,
    overlay: Overlay,
    secret: Option<Secret>,
) -> Result<Chosen, Missing> {
    let name = model.package.as_deref().unwrap_or(&provider.package);
    let unusable = |problem: String| Missing::Unusable { model: wanted.clone(), problem };
    let package = Package::find(name)
        .ok_or_else(|| Missing::Package { provider: wanted.provider.clone(), package: name.to_owned() })?;
    let mut overlay = overlay;
    let mut general = overlay.settings.take().unwrap_or_default();
    if is_brief(name, model) {
        general.entry("textVerbosity").or_insert_with(|| "low".into());
    }
    let own = provider.overlay.settings.clone().unwrap_or_default();

    let id = general.get("provider").and_then(Value::as_str).unwrap_or(&wanted.provider);
    let text = |key: &str| general.get(key).and_then(Value::as_str).filter(|text| !text.is_empty());
    let open = package.open(id, text("baseURL"));
    let key = match &secret {
        Some(Secret::Key { key, .. }) => Some(key.as_str()),
        Some(Secret::OAuth { access, .. }) => Some(access.as_str()),
        None => text("apiKey").or_else(|| text("authToken")).or_else(|| text("accessToken")),
    };
    let open = match key {
        Some(key) => open.api_key(key),
        None => open.no_auth(),
    };

    let mut http = ai::HttpOptions::default().timeout(timeouts(&own, model.family.as_deref()));
    for (name, value) in overlay.headers.iter().flatten() {
        http = http.header(name, value);
    }
    if let Some(encoding) = encoding(&general) {
        http = http.encoding(encoding);
    }
    let settings = general.iter().filter(|(key, _)| !NOT_SENT.contains(&key.as_str()));
    let (options, mut body) = package.options(settings.map(|(key, value)| (key.clone(), value.clone())).collect());
    if let Some(own) = &overlay.body {
        info::merge(&mut body, own);
    }
    if !body.is_empty() {
        http = http.body(Value::Object(body));
    }

    let compatibility = model.compatibility.clone().unwrap_or_default();
    let mut definition = ai::ModelDefinition::api(package.api)
        .capabilities(capabilities(&compatibility, &general, model.capabilities.freeform.as_deref()))
        .compatibility(Deserialize::deserialize(Value::Object(compatibility)).unwrap_or_default());
    if let Some(options) = options {
        definition = definition.provider_options(options);
    }
    let handle = open.try_model_with(model.name_there(), definition).map_err(|error| unusable(error.to_string()))?;
    let life = general.get("cache").and_then(|cache| cache["ttl"].as_str()).and_then(duration);
    Ok(Chosen {
        handle,
        http,
        reference: wanted.clone().full(),
        account: None,
        is_plan: secret.as_ref().is_some_and(chatgpt::is_plan),
        name: model.name.clone(),
        patches: patches(wanted, model),
        capabilities: model.capabilities.clone(),
        cache: life,
        limit: model.limit,
        costs: model.cost.clone(),
    })
}

/// GPT-5 and later have learned to write patches.
fn patches(wanted: &Model, model: &info::Model) -> bool {
    let ids = [wanted.id.to_lowercase(), model.name_there().to_lowercase()];
    let any = |part: &str| ids.iter().any(|id| id.contains(part));
    any("gpt-") && !any("oss") && !any("gpt-4")
}

/// Whether OpenAI's models should be asked for short answers. `package` is how they are reached.
fn is_brief(package: &str, model: &info::Model) -> bool {
    let id = model.name_there().to_lowercase();
    let id = match package {
        "@opencode/ai/providers/openai" | "@opencode/ai/providers/openai/responses" => Some(id.as_str()),
        "@opencode/ai/providers/vercel-ai-gateway" => id.strip_prefix("openai/"),
        _ => None,
    };
    let Some(id) = id else { return false };
    if id.contains("gpt-6") {
        return true;
    }
    // Whether later ones of the fifth generation know the option is not known.
    let known = LazyLock::force(&KNOWS_VERBOSITY);
    !id.contains("-chat") && !id.contains("-image") && known.is_match(id)
}

static KNOWS_VERBOSITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[/.])gpt-5(?:\.[1-6](?:[.:-]|$)|-(?:mini|nano)(?:[.:-]|$)|$)").expect("it is part of the code")
});

fn capabilities(compatibility: &Fields, settings: &Fields, freeform: Option<&[String]>) -> ai::Capabilities {
    let flag = |name: &str| compatibility.get(name).and_then(Value::as_bool);
    let usage = settings.get("includeUsage").and_then(Value::as_bool).filter(|include| !include);
    let explicit = compatibility.get("cacheFormat").and_then(Value::as_str).map(|format| {
        let tools = (format != "alibaba").then_some(CacheTarget::Tools);
        ExplicitCacheCapability::Configured {
            max_breakpoints: None,
            targets: Some(tools.into_iter().chain([CacheTarget::System, CacheTarget::Messages]).collect()),
        }
    });
    let forms = freeform.unwrap_or_default().iter().filter_map(|form| match form.as_str() {
        "text" => Some(FreeformFormat::Text),
        "lark" => Some(FreeformFormat::Lark),
        "regex" => Some(FreeformFormat::Regex),
        _ => None,
    });
    ai::Capabilities {
        tools: Some(ToolCapabilities { freeform: Some(forms.collect()), ..Default::default() }),
        affinity: flag("supportsPromptCacheKey"),
        stream_usage: flag("streamUsage").or(usage),
        reasoning_updates: flag("supportsEffortUpdates"),
        system_updates: flag("supportsSystemUpdates"),
        reasoning_block_binding: flag("supportsThinkingBlockBinding"),
        explicit_cache: explicit,
        ..Default::default()
    }
}

/// Times are in milliseconds, or `false` for no limit.
fn timeouts(settings: &Map<String, Value>, family: Option<&str>) -> TimeoutConfig {
    let read = |name: &str| match settings.get(name)? {
        Value::Bool(false) => Some(Timeout::Disabled),
        value => Some(Timeout::Duration(Duration::from_millis(value.as_f64().filter(|time| *time > 0.0)? as u64))),
    };
    let slow = family.is_some_and(|family| SLOW.iter().any(|slow| family.starts_with(slow)));
    TimeoutConfig {
        total: read("timeout"),
        headers: read("headerTimeout").or(slow.then_some(Timeout::Duration(SLOW_START))),
        chunk: read("chunkTimeout"),
    }
}

/// Whether requests are packed. OpenCode's own servers understand it.
fn encoding(settings: &Fields) -> Option<RequestEncoding> {
    match settings.get("encoding").and_then(Value::as_str) {
        Some("zstd") => return Some(RequestEncoding::Zstd),
        Some("gzip") => return Some(RequestEncoding::Gzip),
        Some("none") => return Some(RequestEncoding::None),
        _ => {}
    }
    let base = settings.get("baseURL").and_then(Value::as_str)?;
    is_opencode(base).then_some(RequestEncoding::Gzip)
}

/// Whether an address is one of OpenCode's.
pub fn is_opencode(base: &str) -> bool {
    let Ok(base) = url::Url::parse(base) else { return false };
    let ours = |host: &str| host == "opencode.ai" || host.ends_with(".opencode.ai");
    base.scheme() == "https" && base.host_str().is_some_and(ours)
}

/// Reads `5m` or `24h`.
fn duration(text: &str) -> Option<Duration> {
    let end = text.find(|letter: char| !letter.is_ascii_digit())?;
    let number: u64 = text[..end].parse().ok()?;
    let unit = match &text[end..] {
        "ms" => return Some(Duration::from_millis(number)),
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        _ => return None,
    };
    Some(Duration::from_secs(number * unit))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn knows_addresses_of_opencode() {
        for (base, expected) in [
            ("https://opencode.ai/inference/go/openai/v1", true),
            ("https://eu.opencode.ai/v1", true),
            ("http://opencode.ai/v1", false),
            ("https://notopencode.ai/v1", false),
            ("https://opencode.ai.example/v1", false),
            ("", false),
        ] {
            assert_eq!(is_opencode(base), expected, "{base}");
        }
    }
}
