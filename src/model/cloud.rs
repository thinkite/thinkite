//! What some providers need besides a key: a region, a project, or a header that says who asks.

use serde_json::Map;

use super::info::{Activation, Model, Overlay, Provider};
use crate::account::Connection;
use crate::account::method::{self, variable};
use crate::account::store::Secret;

const REFERER: [(&str, &str); 2] = [("HTTP-Referer", "https://thinkite.dev/"), ("X-Title", "Thinkite")];

/// These take a key that tells which requests belong together, though they do not say so.
const TAKE_CACHE_KEY: [&str; 12] = [
    "abliteration-ai",
    "aihubmix",
    "anyapi",
    "auriko",
    "edenai",
    "jalapeno",
    "llama",
    "morph",
    "snowflake-cortex",
    "tencent-tokenhub",
    "upstage",
    "venice",
];

/// Any of these lets the AWS tools find a login by themselves.
const AWS_LOGIN: [&str; 5] = [
    "AWS_PROFILE",
    "AWS_ACCESS_KEY_ID",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
];

/// Completes a provider of the catalog.
pub fn complete(provider: &mut Provider, connection: Option<&Connection>) {
    let secret = connection.and_then(|connection| match connection {
        Connection::Account(credential) => Some(&credential.secret),
        Connection::Env(_) => None,
    });
    let answer = |field: &str| secret.and_then(|secret| secret.answer(field)).map(str::to_owned);
    let own = |provider: &Provider, field: &str| provider.overlay.setting(field).map(str::to_owned);
    let has_base = provider.overlay.setting("baseURL").is_some();
    sign(provider);
    if TAKE_CACHE_KEY.contains(&provider.id.as_str()) {
        provider.compatibility = Some(Map::from_iter([("supportsPromptCacheKey".to_owned(), true.into())]));
    }
    match provider.id.as_str() {
        "opencode" if connection.is_none() => {
            provider.activation = Activation::Enabled;
            provider.overlay.set("apiKey", "public");
        }
        "amazon-bedrock" => {
            let external = matches!(secret, Some(Secret::External { method, .. }) if method == method::AWS_PROFILE);
            if let Some(profile) = answer("profile").filter(|_| external) {
                provider.overlay.set("profile", profile);
                provider.activation = Activation::Enabled;
            }
            if variable(&AWS_LOGIN).is_some() {
                provider.activation = Activation::Enabled;
            }
            let region = variable(&["AWS_REGION", "AWS_DEFAULT_REGION"]).unwrap_or_else(|| "us-east-1".to_owned());
            provider.overlay.set("region", region);
        }
        "google-vertex" => {
            let project = answer("project").or_else(|| variable(&method::GOOGLE_PROJECT));
            let location = answer("location").or_else(|| variable(&method::GOOGLE_LOCATION));
            if let Some(project) = project {
                provider.overlay.set("project", project);
                provider.activation = Activation::Enabled;
            }
            provider.overlay.set("location", location.unwrap_or_else(|| "global".to_owned()));
        }
        "azure" => {
            if let Some(resource) = answer("resourceName").or_else(|| variable(&method::AZURE_RESOURCE)) {
                provider.overlay.set("resourceName", resource);
            }
        }
        "cloudflare-ai-gateway" if !has_base => {
            for (field, name) in [("accountId", method::CLOUDFLARE_ACCOUNT), ("gatewayId", method::CLOUDFLARE_GATEWAY)]
            {
                if let Some(value) = answer(field).or_else(|| variable(&[name])) {
                    provider.overlay.set(field, value);
                }
            }
        }
        "cloudflare-workers-ai" if !has_base => {
            let account = answer("accountId").or_else(|| own(provider, "accountId"));
            if let Some(account) = account.or_else(|| variable(&[method::CLOUDFLARE_ACCOUNT])) {
                provider.overlay.set("accountId", account);
            }
        }
        "snowflake-cortex" => {
            if let Some(account) = answer("account").or_else(|| variable(&["SNOWFLAKE_ACCOUNT"])) {
                provider.overlay.set("account", account);
            }
        }
        _ => {}
    }
}

/// These remember the start of a conversation with Claude only if they are told where it ends.
pub fn explain_cache(model: &mut Model) {
    let mut add = |name: &str, value: &str| {
        let known = model.compatibility.get_or_insert_default();
        known.entry(name).or_insert_with(|| value.into());
    };
    match model.provider.as_str() {
        "snowflake-cortex" => add("maxTokensField", "max_completion_tokens"),
        "databricks" => {}
        _ => return,
    }
    if model.model.as_deref().unwrap_or(&model.id).contains("claude") {
        add("cacheFormat", "anthropic");
    }
}

/// Without a key only the free models of OpenCode answer.
pub fn is_out_of_reach(provider: &Provider, model: &Model) -> bool {
    provider.id == "opencode" && provider.overlay.setting("apiKey") == Some("public") && !model.is_free()
}

/// Some providers want to know which program asks.
fn sign(provider: &mut Provider) {
    const COMPATIBLE: &str = "@opencode/ai/providers/openai-compatible";
    let base = provider.overlay.setting("baseURL").unwrap_or_default();
    let extra: &[(&str, &str)] = match (provider.package.as_str(), base) {
        ("@opencode/ai/providers/openrouter", _)
        | (COMPATIBLE, "https://api.kilo.ai/api/gateway" | "https://zenmux.ai/api/v1") => &[],
        (COMPATIBLE, "https://integrate.api.nvidia.com/v1") => &[("X-BILLING-INVOKE-ORIGIN", "Thinkite")],
        (COMPATIBLE, "https://api.llmgateway.io/v1") => &[("X-Source", "thinkite")],
        ("@opencode/ai/providers/cerebras", _) => {
            let headers = [("X-Cerebras-3rd-Party-Integration".to_owned(), "thinkite".to_owned())];
            provider.overlay.headers = Some(headers.into());
            return;
        }
        _ => return,
    };
    let headers = REFERER.iter().chain(extra).map(|(name, value)| ((*name).to_owned(), (*value).to_owned()));
    provider.overlay.headers = Some(headers.collect());
}

/// Fills the gaps of an address like `https://${AWS_REGION}.example.com`. What is left cannot be known.
pub fn address(base: &str, settings: &Overlay) -> Result<String, Vec<String>> {
    let location = settings.setting("location").unwrap_or("global");
    let known = |name: &str| match name {
        "AWS_REGION" => settings.setting("region").map(str::to_owned),
        "GOOGLE_VERTEX_PROJECT" => settings.setting("project").map(str::to_owned),
        "GOOGLE_VERTEX_LOCATION" => Some(location.to_owned()),
        "GOOGLE_VERTEX_ENDPOINT" => Some(match location {
            "global" => "aiplatform.googleapis.com".to_owned(),
            // Europe and the States as a whole have addresses of their own kind.
            "eu" | "us" => format!("aiplatform.{location}.rep.googleapis.com"),
            region => format!("{region}-aiplatform.googleapis.com"),
        }),
        "AZURE_RESOURCE_NAME" | "AZURE_COGNITIVE_SERVICES_RESOURCE_NAME" => {
            settings.setting("resourceName").map(str::to_owned)
        }
        "SNOWFLAKE_ACCOUNT" => settings.setting("account").map(str::to_owned),
        "DATABRICKS_HOST" => variable(&[name]).map(|host| {
            let host = host.trim_end_matches('/');
            host.trim_start_matches("https://").trim_start_matches("http://").to_owned()
        }),
        _ => None,
    };
    let (mut full, mut rest, mut missing) = (String::new(), base, vec![]);
    while let Some((before, after)) = rest.split_once("${") {
        let Some((name, after)) = after.split_once('}') else { break };
        full.push_str(before);
        match known(name).or_else(|| variable(&[name])) {
            Some(value) => full.push_str(&value),
            None => missing.push(name.to_owned()),
        }
        rest = after;
    }
    full.push_str(rest);
    if missing.is_empty() { Ok(full) } else { Err(missing) }
}
