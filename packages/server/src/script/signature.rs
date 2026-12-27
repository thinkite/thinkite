//! Writes the schema of a tool the way TypeScript would, which models read best.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

const MAX_DEPTH: usize = 8;
const MAX_WIDTH: usize = 120;

static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap());

/// How a script calls the tool at `path`.
pub fn expression<'a>(path: impl IntoIterator<Item = &'a str>) -> String {
    let step = |name: &str| match IDENTIFIER.is_match(name) {
        true => format!(".{name}"),
        false => format!("[{}]", Value::from(name)),
    };
    format!("tools{}", path.into_iter().map(step).collect::<String>())
}

/// The type of a value on one line.
pub fn short(schema: &Value) -> String {
    Writer { pretty: false }.write(schema, &Definitions::new(), 0, &[])
}

/// The type of a value with what the schema says about its fields.
pub fn long(schema: &Value) -> String {
    Writer { pretty: true }.write(schema, &Definitions::new(), 0, &[])
}

type Definitions<'a> = BTreeMap<&'a str, &'a Value>;

struct Writer {
    pretty: bool,
}

/// The name of the definition that a reference inside a schema leads to.
pub fn definition(reference: &str) -> Option<String> {
    let name = reference.strip_prefix("#/$defs/").or_else(|| reference.strip_prefix("#/definitions/"))?;
    let name = percent_encoding::percent_decode_str(name).decode_utf8().ok()?;
    (!name.contains('/')).then(|| name.replace("~1", "/").replace("~0", "~"))
}

fn fields<'a>(schema: &'a Value, key: &str) -> impl Iterator<Item = (&'a str, &'a Value)> {
    schema[key].as_object().into_iter().flatten().map(|(name, value)| (name.as_str(), value))
}

fn items<'a>(schema: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    schema[key].as_array().into_iter().flatten()
}

fn without(schema: &Value, keys: &[&str]) -> Value {
    let kept = schema.as_object().into_iter().flatten().filter(|(key, _)| !keys.contains(&key.as_str()));
    kept.map(|(key, value)| (key.clone(), value.clone())).collect::<Map<_, _>>().into()
}

/// A type that has to be all of these.
fn all_of(members: Vec<String>) -> String {
    let mut members: Vec<_> = members.into_iter().filter(|member| member != "unknown").collect();
    match members.len() {
        0 => "unknown".to_owned(),
        1 => members.remove(0),
        _ => {
            let member = |member: &String| if member.contains(" | ") { format!("({member})") } else { member.clone() };
            members.iter().map(member).collect::<Vec<_>>().join(" & ")
        }
    }
}

/// Whether some reference leads nowhere.
fn is_broken(schema: &Value, definitions: &Definitions, seen: &[String]) -> bool {
    if let Some(reference) = schema["$ref"].as_str() {
        let Some(name) = definition(reference).filter(|name| !seen.contains(name)) else { return true };
        let Some(target) = definitions.get(name.as_str()) else { return true };
        if is_broken(target, definitions, &[seen, &[name]].concat()) {
            return true;
        }
    }
    let parts = ["anyOf", "oneOf", "allOf"].into_iter().flat_map(|key| items(schema, key));
    let parts = parts.chain(fields(schema, "properties").map(|(_, value)| value));
    let parts = parts.chain(["items", "additionalProperties"].iter().filter_map(|key| schema.get(*key)));
    parts.into_iter().any(|part| is_broken(part, definitions, seen))
}

/// Some libraries write a plain number as one of these, or a text for the numbers JSON does not have.
fn is_odd_number(schema: &Value) -> bool {
    let odd = |value: &Value| matches!(value.as_str(), Some("NaN" | "Infinity" | "-Infinity"));
    schema["type"] == "string" && items(schema, "enum").next().is_some() && items(schema, "enum").all(odd)
}

impl Writer {
    fn write<'a>(&self, schema: &'a Value, known: &Definitions<'a>, depth: usize, seen: &[String]) -> String {
        if depth > MAX_DEPTH {
            return "unknown".to_owned();
        }
        let mut known = known.clone();
        known.extend(fields(schema, "definitions").chain(fields(schema, "$defs")));
        let known = &known;
        let deeper = |schema: &Value| self.write(schema, known, depth + 1, seen);
        if let Some(reference) = schema["$ref"].as_str() {
            let name = definition(reference).filter(|name| !seen.contains(name));
            let Some(target) = name.as_ref().and_then(|name| known.get(name.as_str())) else {
                return "unknown".to_owned();
            };
            let seen: Vec<_> = seen.iter().cloned().chain(name.clone()).collect();
            return all_of(vec![self.write(target, known, depth, &seen), deeper(&without(schema, &["$ref"]))]);
        }
        if let Some(only) = schema.get("const") {
            return only.to_string();
        }
        if let Some(values) = schema["enum"].as_array() {
            let values: Vec<_> = values.iter().map(Value::to_string).collect();
            return if values.is_empty() { "never".to_owned() } else { values.join(" | ") };
        }
        if let Some(listed) = schema["anyOf"].as_array().or_else(|| schema["oneOf"].as_array()) {
            let is_number = |schema: &&Value| schema["type"] == "number";
            let has_number = listed.iter().any(|one| is_number(&one));
            let listed: Vec<_> = listed.iter().filter(|one| !has_number || !is_odd_number(one)).collect();
            if has_number && listed.iter().all(is_number) {
                return "number".to_owned();
            }
            if let [object, array] = listed[..]
                && object["type"] == "object"
                && object.get("properties").is_none()
                && array["type"] == "array"
                && array.get("items").is_none()
            {
                return "{}".to_owned();
            }
            let members: Vec<_> = listed.into_iter().map(deeper).collect();
            if members.iter().any(|member| member == "unknown") {
                return "unknown".to_owned();
            }
            return all_of(vec![members.join(" | "), deeper(&without(schema, &["anyOf", "oneOf"]))]);
        }
        if let Some(parts) = schema["allOf"].as_array() {
            if parts.iter().any(|part| is_broken(part, known, &[])) {
                return "unknown".to_owned();
            }
            let own = deeper(&without(schema, &["allOf"]));
            return all_of(std::iter::once(own).chain(parts.iter().map(deeper)).collect());
        }
        if let Some(kinds) = schema["type"].as_array() {
            let one = |kind: &Value| {
                let mut schema = schema.clone();
                schema["type"] = kind.clone();
                deeper(&schema)
            };
            return kinds.iter().map(one).collect::<Vec<_>>().join(" | ");
        }
        match schema["type"].as_str() {
            Some(kind @ ("string" | "number" | "boolean" | "null")) => kind.to_owned(),
            Some("integer") => "number".to_owned(),
            Some("array") => format!("Array<{}>", deeper(schema.get("items").unwrap_or(&Value::Null))),
            Some("object") => self.object(schema, depth, deeper),
            _ if schema["properties"].is_object() => self.object(schema, depth, deeper),
            _ => "unknown".to_owned(),
        }
    }

    fn object(&self, schema: &Value, depth: usize, deeper: impl Fn(&Value) -> String) -> String {
        let field = |(name, value): (&str, &Value)| {
            let is_required = items(schema, "required").any(|required| required == name);
            let key = if IDENTIFIER.is_match(name) { name.to_owned() } else { Value::from(name).to_string() };
            format!("{key}{}: {}", if is_required { "" } else { "?" }, deeper(value))
        };
        let extra = &schema["additionalProperties"];
        let extra = extra.is_object().then(|| format!("[key: string]: {}", deeper(extra)));
        let properties = fields(schema, "properties");
        if !self.pretty {
            let fields: Vec<_> = properties.map(field).chain(extra).collect();
            return if fields.is_empty() { "{}".to_owned() } else { format!("{{ {} }}", fields.join("; ")) };
        }
        let pad = "  ".repeat(depth + 1);
        let lines = properties.map(|entry| format!("{}{pad}{},\n", comment(entry.1, &pad), field(entry)));
        let lines: String = lines.chain(extra.map(|extra| format!("{pad}{extra},\n"))).collect();
        if lines.is_empty() { "{}".to_owned() } else { format!("{{\n{lines}{}}}", "  ".repeat(depth)) }
    }
}

/// What the type of a value does not say.
fn rules(schema: &Value) -> Vec<String> {
    let is_whole = schema["type"] == "integer";
    let mut rules = vec![];
    if schema["deprecated"] == true {
        rules.push("@deprecated".to_owned());
    }
    rules.extend(schema.get("default").map(|value| format!("@default {value}")));
    rules.extend(schema["format"].as_str().map(|format| format!("@format {format}")));
    if is_whole {
        rules.push("@integer".to_owned());
    }
    // The largest whole number that JavaScript can count to is no limit worth telling.
    let is_edge =
        |value: &Value| is_whole && value.as_f64().is_some_and(|value| value.abs() == 9_007_199_254_740_991.0);
    let number = |key: &str| {
        let value = schema.get(key).filter(|value| value.is_number() && !is_edge(value))?;
        Some(format!("@{key} {value}"))
    };
    let limits = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength"];
    rules.extend(limits.into_iter().filter_map(number));
    rules.extend(schema["pattern"].as_str().map(|pattern| format!("@pattern {pattern}")));
    rules.extend(["minItems", "maxItems"].into_iter().filter_map(number));
    if schema["uniqueItems"] == true {
        rules.push("@uniqueItems true".to_owned());
    }
    rules
}

fn about(schema: &Value, width: usize) -> Vec<String> {
    let rules = rules(schema).join(" ");
    let text = schema["description"].as_str().unwrap_or_default().trim_end();
    let lines: Vec<_> = text.split('\n').map(str::trim_end).skip_while(|line| line.is_empty()).collect();
    if let [line] = lines[..]
        && !rules.is_empty()
        && !rules.contains('\n')
    {
        let joined = format!("{line}{} {rules}", if line.ends_with('.') { "" } else { "." });
        if width + joined.encode_utf16().count() + 7 <= MAX_WIDTH {
            return vec![joined];
        }
    }
    let rules = rules.split('\n').filter(|_| !rules.is_empty());
    lines.into_iter().chain(rules).map(str::to_owned).collect()
}

fn comment(schema: &Value, pad: &str) -> String {
    let mut lines = about(schema, pad.len());
    let is = |kind: &str| schema["type"] == kind || items(schema, "type").any(|one| one == kind);
    // Only what is directly inside. Further in, nobody could tell which level is meant.
    let mut inside = |label: &str, schema: &Value| {
        for (index, line) in about(schema, pad.len() + label.len() + 2).into_iter().enumerate() {
            lines.push(match index {
                0 => format!("{label}: {line}"),
                _ if line.is_empty() => line,
                _ => format!("  {line}"),
            });
        }
    };
    if is("array") && schema["items"].is_object() {
        inside("Each item", &schema["items"]);
    }
    let extra = &schema["additionalProperties"];
    if (is("object") || schema["properties"].is_object()) && extra.is_object() {
        let has_fields = fields(schema, "properties").next().is_some();
        inside(if has_fields { "Each additional value" } else { "Each value" }, extra);
    }
    // Nothing in the schema may end the comment.
    let lines: Vec<_> = lines.iter().map(|line| line.replace("*/", "* /")).collect();
    match &lines[..] {
        [] => String::new(),
        [line] if pad.len() + line.encode_utf16().count() + 7 <= MAX_WIDTH => format!("{pad}/** {line} */\n"),
        lines => {
            let line = |line: &String| if line.is_empty() { format!("{pad} *\n") } else { format!("{pad} * {line}\n") };
            format!("{pad}/**\n{}{pad} */\n", lines.iter().map(line).collect::<String>())
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn on_one_line() {
        let schema = json!({"type": "object", "required": ["a"], "properties": {
            "a": {"type": "integer"}, "b-c": {"type": "array", "items": {"enum": ["x", 1]}},
            "me": {"$ref": "#/$defs/me"}}, "$defs": {"me": {"type": "object", "properties": {"me": {"$ref": "#/$defs/me"}}}},
        });
        assert_eq!(short(&schema), r#"{ a: number; "b-c"?: Array<"x" | 1>; me?: { me?: unknown } }"#);
        assert_eq!(short(&json!({"type": "object"})), "{}");
        assert_eq!(short(&json!({})), "unknown");
    }

    #[test]
    fn expressions() {
        assert_eq!(expression(["a", "b-c", "1"]), r#"tools.a["b-c"]["1"]"#);
    }
}
