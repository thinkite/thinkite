//! Checks the arguments of a tool against its schema, and says what does not fit and where.

use serde_json::{Map, Value};

use crate::script::signature::definition;

/// How many problems the model is told at once.
const MAX_ISSUES: usize = 5;

struct Checker<'a> {
    root: &'a Value,
    strict: bool,
    issues: Vec<String>,
}

/// The problems, one on each line. `None` if there are none. Without `strict` the lengths of texts are left to the tool.
pub fn check(value: &Value, schema: &Value, strict: bool) -> Option<String> {
    let mut checker = Checker { root: schema, strict, issues: vec![] };
    checker.any(value, schema, "");
    let mut issues = checker.issues;
    let more = issues.len().saturating_sub(MAX_ISSUES);
    issues.truncate(MAX_ISSUES);
    if more > 0 {
        issues.push(format!("- ...and {more} more {}", if more == 1 { "issue" } else { "issues" }));
    }
    (!issues.is_empty()).then(|| issues.join("\n"))
}

fn is(value: &Value, kind: &str) -> bool {
    match kind {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "number" | "integer" => value.is_number(),
        "string" => value.is_string(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => true,
    }
}

fn list<'a>(schema: &'a Value, key: &str) -> &'a [Value] {
    schema[key].as_array().map_or(&[], Vec::as_slice)
}

/// The types a schema allows, if it says so.
fn kinds(schema: &Value) -> Vec<&str> {
    match &schema["type"] {
        Value::String(kind) => vec![kind],
        Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => vec![],
    }
}

impl<'a> Checker<'a> {
    fn issue(&mut self, path: &str, problem: impl std::fmt::Display) {
        let path = if path.is_empty() { "root" } else { path };
        self.issues.push(format!("- {path}: {problem}"));
    }

    fn target(&self, schema: &'a Value) -> &'a Value {
        let name = schema["$ref"].as_str().and_then(definition);
        let target = name.and_then(|name| ["$defs", "definitions"].iter().find_map(|key| self.root[*key].get(&name)));
        target.unwrap_or(schema)
    }

    /// The values a schema allows, in words.
    fn name(&self, schema: &'a Value) -> String {
        let schema = self.target(schema);
        if let Some(only) = schema.get("const") {
            return only.to_string();
        }
        let values: Vec<_> = list(schema, "enum").iter().map(Value::to_string).collect();
        if !values.is_empty() {
            return values.join(" | ");
        }
        let kinds = kinds(schema).into_iter().map(|kind| if kind == "integer" { "number" } else { kind });
        kinds.collect::<Vec<_>>().join(" | ")
    }

    /// Whether a value could be meant by a schema: it has the right type, and the fields that tell variants apart fit.
    fn may_be(&self, value: &Value, schema: &'a Value) -> bool {
        let schema = self.target(schema);
        let (kinds, values) = (kinds(schema), list(schema, "enum"));
        let tells = |(name, field): (&String, &Value)| match (value.get(name), field.get("const")) {
            (Some(value), Some(only)) => value == only,
            _ => true,
        };
        (kinds.is_empty() || kinds.iter().any(|kind| is(value, kind)))
            && (values.is_empty() || values.contains(value))
            && schema.get("const").is_none_or(|only| only == value)
            && schema["properties"].as_object().is_none_or(|fields| fields.iter().all(tells))
    }

    fn any(&mut self, value: &Value, schema: &'a Value, path: &str) {
        let schema = self.target(schema);
        if !schema.is_object() {
            return;
        }
        let is_known = schema.get("const").is_none_or(|only| only == value)
            && (list(schema, "enum").is_empty() || list(schema, "enum").contains(value));
        let kinds = kinds(schema);
        if !is_known || !(kinds.is_empty() || kinds.iter().any(|kind| is(value, kind))) {
            return self.issue(path, format!("Expected {}", self.name(schema)));
        }
        for part in list(schema, "allOf") {
            self.any(value, part, path);
        }
        self.variants(value, schema, path);
        match value {
            Value::Object(fields) => self.object(fields, schema, path),
            Value::Array(items) => self.array(items, schema, path),
            Value::String(text) if self.strict => {
                let length = text.chars().count() as u64;
                if let Some(least) = schema["minLength"].as_u64().filter(|least| length < *least) {
                    self.issue(path, format!("Expected a string with at least {least} code points"));
                }
                if let Some(most) = schema["maxLength"].as_u64().filter(|most| length > *most) {
                    self.issue(path, format!("Expected a string with at most {most} code points"));
                }
            }
            Value::Number(_) => self.number(value.as_f64().unwrap_or_default(), &kinds, schema, path),
            _ => {}
        }
    }

    fn variants(&mut self, value: &Value, schema: &'a Value, path: &str) {
        let only_one = schema["oneOf"].is_array();
        let variants = if only_one { list(schema, "oneOf") } else { list(schema, "anyOf") };
        if variants.is_empty() {
            return;
        }
        let candidates: Vec<_> = variants.iter().filter(|variant| self.may_be(value, variant)).collect();
        let results: Vec<_> = candidates
            .into_iter()
            .map(|variant| {
                let mut checker = Checker { issues: vec![], ..*self };
                checker.any(value, variant, path);
                checker.issues
            })
            .collect();
        match results.iter().filter(|issues| issues.is_empty()).count() {
            0 => match results.into_iter().next() {
                Some(issues) => self.issues.extend(issues),
                None => {
                    let names: Vec<_> = variants.iter().map(|variant| self.name(variant)).collect();
                    self.issue(path, format!("Expected {}", names.join(" | ")));
                }
            },
            1 => {}
            _ if only_one => self.issue(path, "Expected exactly one member to match"),
            _ => {}
        }
    }

    fn object(&mut self, fields: &Map<String, Value>, schema: &'a Value, path: &str) {
        let at = |name: &str| if path.is_empty() { name.to_owned() } else { format!("{path}.{name}") };
        let known = schema["properties"].as_object();
        let required = list(schema, "required").iter().filter_map(Value::as_str);
        let declared: Vec<_> = known.into_iter().flatten().map(|(name, _)| name.as_str()).collect();
        let others: Vec<_> = required.clone().filter(|name| !declared.contains(name)).collect();
        for name in declared.iter().copied().chain(others) {
            match fields.get(name) {
                Some(value) => self.any(value, &schema["properties"][name], &at(name)),
                None if required.clone().any(|required| required == name) => self.issue(&at(name), "Missing key"),
                None => {}
            }
        }
        for (name, value) in fields.iter().filter(|(name, _)| !declared.contains(&name.as_str())) {
            self.any(value, &schema["additionalProperties"], &at(name));
        }
    }

    fn array(&mut self, items: &[Value], schema: &'a Value, path: &str) {
        for (index, item) in items.iter().enumerate() {
            let schema = schema["prefixItems"].get(index).unwrap_or(&schema["items"]);
            self.any(item, schema, &format!("{path}[{index}]"));
        }
        let length = items.len() as u64;
        if let Some(least) = schema["minItems"].as_u64().filter(|least| length < *least) {
            self.issue(path, format!("Expected a value with a length of at least {least}"));
        }
        if let Some(most) = schema["maxItems"].as_u64().filter(|most| length > *most) {
            self.issue(path, format!("Expected a value with a length of at most {most}"));
        }
        let is_twice = |(index, item): (usize, &Value)| items[..index].contains(item);
        if schema["uniqueItems"] == true && items.iter().enumerate().any(is_twice) {
            self.issue(path, "Expected an array with unique items");
        }
    }

    fn number(&mut self, value: f64, kinds: &[&str], schema: &'a Value, path: &str) {
        if kinds.contains(&"integer") && !kinds.contains(&"number") && value.fract() != 0.0 {
            return self.issue(path, "Expected an integer");
        }
        type Rule = (&'static str, &'static str, fn(f64, f64) -> bool);
        let rules: [Rule; 5] = [
            ("minimum", "a value greater than or equal to", |value, limit| value >= limit),
            ("maximum", "a value less than or equal to", |value, limit| value <= limit),
            ("exclusiveMinimum", "a value greater than", |value, limit| value > limit),
            ("exclusiveMaximum", "a value less than", |value, limit| value < limit),
            ("multipleOf", "a value that is a multiple of", |value, limit| {
                let times = value / limit;
                (times - times.round()).abs() < 1e-9
            }),
        ];
        for (key, words, fits) in rules {
            let limit = &schema[key];
            if limit.as_f64().is_some_and(|limit| !fits(value, limit)) {
                self.issue(path, format!("Expected {words} {limit}"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn issues(value: Value, field: Value) -> String {
        check(&json!({"a": value}), &json!({"type": "object", "properties": {"a": field}}), true).unwrap_or_default()
    }

    #[test]
    fn plain_values() {
        assert_eq!(issues(json!(1), json!({"type": "string"})), "- a: Expected string");
        assert_eq!(issues(json!(1), json!({"type": ["string", "null"]})), "- a: Expected string | null");
        assert_eq!(issues(json!(1.5), json!({"type": "integer"})), "- a: Expected an integer");
        assert_eq!(issues(json!("1"), json!({"type": "integer"})), "- a: Expected number");
        assert_eq!(issues(json!("z"), json!({"enum": ["x", "y"]})), r#"- a: Expected "x" | "y""#);
        assert_eq!(issues(json!(1), json!({"type": "number", "minimum": 1, "multipleOf": 0.1})), "");
        assert_eq!(issues(json!(1), json!({})), "");
    }

    #[test]
    fn parts() {
        let schema = json!({"type": "object", "properties": {"b": {"type": "string"}, "c": {"$ref": "#/$defs/c"}},
            "required": ["b", "d"], "$defs": {"c": {"type": "array", "items": {"type": "number"}}}});
        let found = check(&json!({"c": [1, "x"]}), &schema, true).unwrap();
        assert_eq!(found, "- b: Missing key\n- c[1]: Expected number\n- d: Missing key");
        assert_eq!(check(&json!([]), &schema, true).unwrap(), "- root: Expected object");
    }

    #[test]
    fn variants() {
        let shape = |kind: &str, field: &str| {
            json!({"type": "object", "required": ["kind", field],
                "properties": {"kind": {"const": kind}, field: {"type": "string"}}})
        };
        let schema = json!({"anyOf": [shape("x", "one"), shape("y", "two"), {"type": "string"}]});
        assert_eq!(issues(json!({"kind": "y"}), schema.clone()), "- a.two: Missing key");
        assert_eq!(issues(json!("text"), schema), "");
        let schema = json!({"anyOf": [{"type": "string"}, {"type": "number"}]});
        assert_eq!(issues(json!(true), schema), "- a: Expected string | number");
        assert_eq!(issues(json!(1), json!({"oneOf": [{}, {}]})), "- a: Expected exactly one member to match");
    }
}
