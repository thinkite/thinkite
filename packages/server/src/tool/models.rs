//! Finds the exact name of a model, for the tools that take one. For scripts.

use std::cmp::Reverse;

use serde::Deserialize;
use serde_json::{Value, json};

use super::{Call, Failure, Output};
use crate::model::info::{Model, Provider};

pub const NAME: &str = "harness_models";
pub const DESCRIPTION: &str = "Search the models available to use. Use this to turn a model name the user mentions into an exact \
     reference for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user \
     explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not \
     mean free.";

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    #[serde(default)]
    query: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    all: bool,
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

pub fn schema() -> Value {
    let text = |description: &str| json!({"type": "string", "description": description});
    json!({
        "type": "object",
        "properties": {
            "query": text("Text to search for in model names and IDs."),
            "provider": text("Provider ID or name to filter by. Try your own provider first."),
            "all": {
                "type": "boolean",
                "description": "Include older versions of each model family. By default only the newest version is listed.",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 100,
                "description": "Maximum number of models to return. Defaults to 20.",
            },
            "offset": {
                "type": "integer",
                "minimum": 0,
                "description": "Number of models to skip, for paging through results.",
            },
        },
        "additionalProperties": false,
    })
}

pub fn output_schema() -> Value {
    let object = |fields: Value| {
        let required: Vec<_> = fields.as_object().into_iter().flatten().map(|(name, _)| name.clone()).collect();
        json!({"type": "object", "properties": fields, "required": required})
    };
    let list = |items: Value| json!({"type": "array", "items": items});
    let text = json!({"type": "string"});
    let number = json!({"type": "number"});
    let cost =
        object(json!({"input": number, "output": number, "cache": object(json!({"read": number, "write": number}))}));
    let model = object(json!({
        "id": {"type": "string", "description": "providerID/modelID"},
        "name": text,
        "released": {
            "type": "integer",
            "description": "Release date as a Unix timestamp in milliseconds, or 0 when unknown.",
        },
        "variants": list(text.clone()),
        "cost": {"type": "array", "items": cost, "description": "Pricing in USD per million tokens."},
        "status": text,
    }));
    object(json!({
        "total": {"type": "integer", "description": "Number of matching models across all pages."},
        "next": {"type": ["integer", "null"], "description": "Offset of the next page, or null on the last page."},
        "providers": {
            "type": "array",
            "items": object(json!({
                "id": text,
                "name": text,
                "models": {"type": "array", "items": model, "description": "Newest first."},
            })),
            "description": "Matching models grouped by provider. Your own provider comes first.",
        },
    }))
}

pub fn run(call: &Call<'_>, input: Value) -> Result<Output, Failure> {
    let Input { query, provider, all, limit, offset } = call.arguments(NAME, input)?;
    let (query, wanted) = (query.to_lowercase(), provider.trim().to_lowercase());
    let own = call.turn.session.model.as_ref().map(|model| &model.provider);

    let mut providers = call.turn.catalog.providers();
    providers.retain(|ready| {
        let Provider { id, name, .. } = &ready.provider;
        wanted.is_empty() || id.to_lowercase() == wanted || name.to_lowercase() == wanted
    });
    providers.sort_by_key(|ready| (own != Some(&ready.provider.id), ready.provider.id.clone()));

    let mut found = vec![];
    for ready in &providers {
        let provider = &ready.provider;
        let mut models: Vec<_> = ready.models.values().filter(|model| model.enabled && model.is_chat()).collect();
        models.retain(|model| {
            let text = format!("{}/{} {}", provider.id, model.id, model.name).to_lowercase();
            query.split_whitespace().all(|word| text.contains(word))
        });
        models.sort_by_key(|model| Reverse(model.time.released));
        for model in &models {
            // Whoever only looks around sees the newest of each family. A version that the user names is never hidden.
            let newest = || models.iter().find(|other| other.family == model.family);
            let old = || model.family.is_some() && newest().is_some_and(|new| new.time.released != model.time.released);
            if all || !query.trim().is_empty() || !old() {
                found.push((provider, *model));
            }
        }
    }

    let page: Vec<_> = found.iter().skip(offset).take(limit.unwrap_or(20)).collect();
    let end = offset + page.len();
    let groups = page.chunk_by(|(one, _), (other, _)| one.id == other.id).map(|group| {
        let Provider { id, name, .. } = group[0].0;
        json!({"id": id, "name": name, "models": group.iter().map(|(_, model)| entry(model)).collect::<Vec<_>>()})
    });
    let groups: Vec<_> = groups.collect();
    let next = (end < found.len()).then_some(end);
    let output = json!({"total": found.len(), "next": next, "providers": groups});
    Ok(Output::text(output.to_string()).giving(call, || output.clone()))
}

fn entry(model: &Model) -> Value {
    json!({
        "id": format!("{}/{}", model.provider, model.id),
        "name": model.name,
        "released": model.time.released,
        "variants": model.variants.iter().map(|variant| &variant.id).collect::<Vec<_>>(),
        "cost": model.cost,
        "status": model.status,
    })
}
