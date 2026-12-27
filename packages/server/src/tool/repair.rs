//! Puts right what models often get wrong in the arguments of a tool: numbers and lists written as text, a single
//! value where a list is wanted, fields that nobody knows. Only where the schema leaves no doubt what was meant.

use serde_json::{Map, Value};

const MAX_DEPTH: usize = 6;
/// The largest whole number that JavaScript can count to.
const MAX_WHOLE: f64 = 9_007_199_254_740_991.0;

pub fn repair(value: Value, schema: &Value) -> Value {
    Repair { root: schema }.any(value, schema, 0)
}

struct Repair<'a> {
    root: &'a Value,
}

fn is_schema(value: &&Value) -> bool {
    value.is_object()
}

/// What JavaScript calls the type of a value.
fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => "object",
    }
}

fn unpacked(value: &Value) -> Option<Value> {
    serde_json::from_str(value.as_str()?).ok()
}

impl Repair<'_> {
    fn any(&self, value: Value, schema: &Value, depth: usize) -> Value {
        if depth > MAX_DEPTH {
            return value;
        }
        if let Some(path) = schema["$ref"].as_str() {
            let known = path.strip_prefix("#/$defs/").or_else(|| path.strip_prefix("#/definitions/"));
            let target = known.filter(|name| !name.contains('/')).and_then(|_| self.root.pointer(&path[1..]));
            return match target.filter(is_schema) {
                Some(target) => self.any(value, target, depth + 1),
                None => value,
            };
        }
        match &schema["type"] {
            Value::String(kind) => self.one(value, kind, schema, depth),
            Value::Array(kinds) => {
                let mut others = kinds.iter().filter_map(Value::as_str).filter(|kind| *kind != "null");
                match (others.next(), others.next()) {
                    (Some(only), None) if !kinds.iter().any(|known| known == kind(&value)) => {
                        self.one(value, only, schema, depth + 1)
                    }
                    _ => value,
                }
            }
            Value::Null => self.either(value, schema, depth),
            _ => value,
        }
    }

    /// Of several schemas only one says more than that there may be nothing.
    fn either(&self, value: Value, schema: &Value, depth: usize) -> Value {
        let branches = match (schema["anyOf"].as_array(), schema["oneOf"].as_array()) {
            (Some(branches), None) | (None, Some(branches)) => branches,
            _ => return value,
        };
        let fits = value.is_null() || branches.iter().any(|branch| branch["type"] == kind(&value));
        let mut others = branches.iter().filter(|branch| branch["type"] != "null");
        match (others.next(), others.next()) {
            (Some(only), None) if !fits && only.is_object() => self.any(value, only, depth + 1),
            _ => value,
        }
    }

    fn one(&self, value: Value, kind: &str, schema: &Value, depth: usize) -> Value {
        match (kind, value.as_str()) {
            ("number" | "integer", Some(text)) => number(text, kind == "integer").unwrap_or(value),
            ("boolean", Some("true")) => true.into(),
            ("boolean", Some("false")) => false.into(),
            ("object", _) => self.object(value, schema, depth),
            ("array", _) => self.array(value, schema, depth),
            _ => value,
        }
    }

    fn object(&self, value: Value, schema: &Value, depth: usize) -> Value {
        let fields = match unpacked(&value) {
            Some(Value::Object(fields)) => fields,
            _ => match value {
                Value::Object(fields) => fields,
                other => return other,
            },
        };
        let required: Vec<_> = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let patterned = schema["patternProperties"].is_object();
        let composed = ["allOf", "anyOf", "oneOf"].iter().any(|key| schema[key].is_array());
        let extra = &schema["additionalProperties"];
        // Something may only be left out if the rest is all there.
        let closed = *extra == false && !patterned && !composed && required.iter().all(|key| fields.contains_key(*key));
        let extra = (!patterned && !closed).then_some(extra).filter(is_schema);
        let mut repaired = Map::new();
        for (key, value) in fields {
            let Some(field) = schema["properties"].get(&key) else {
                match extra {
                    _ if closed => {}
                    Some(extra) => drop(repaired.insert(key, self.any(value, extra, depth + 1))),
                    None => drop(repaired.insert(key, value)),
                }
                continue;
            };
            // A field with a single plain type can take neither of these, so they only stand for "not given".
            let is_plain = ["anyOf", "oneOf", "allOf", "enum", "const", "$ref", "nullable"]
                .iter()
                .all(|key| field.get(key).is_none());
            let kind = field["type"].as_str().filter(|kind| *kind != "null");
            let can_miss = is_plain && kind.is_some() && !composed && !required.contains(&key.as_str());
            let is_empty = kind != Some("object") && value.as_object().is_some_and(Map::is_empty);
            if !(can_miss && (value.is_null() || is_empty)) {
                let value = if field.is_object() { self.any(value, field, depth + 1) } else { value };
                repaired.insert(key, value);
            }
        }
        Value::Object(repaired)
    }

    fn array(&self, value: Value, schema: &Value, depth: usize) -> Value {
        let items = &schema["items"];
        let (first, rest) = match schema["prefixItems"].as_array() {
            Some(first) => (Some(first), items),
            None => match items.as_array() {
                Some(first) => (Some(first), &schema["additionalItems"]),
                None => (None, items),
            },
        };
        let list = match unpacked(&value) {
            Some(Value::Array(list)) => Some(list),
            _ => value.as_array().cloned(),
        };
        if let Some(list) = list {
            let one = |(index, value)| {
                let schema =
                    first.and_then(|first| first.get(index)).filter(|first: &&Value| !first.is_null()).unwrap_or(rest);
                if schema.is_object() { self.any(value, schema, depth + 1) } else { value }
            };
            return list.into_iter().enumerate().map(one).collect();
        }
        if first.is_some() || !items.is_object() {
            return value;
        }
        let single = self.any(value.clone(), items, depth + 1);
        let fits = match items["type"].as_str() {
            Some("object") => single.is_object(),
            Some("array") => single.is_array(),
            Some("integer") => single.as_f64().is_some_and(is_whole),
            Some("number") => single.is_number(),
            Some("string") => single.is_string(),
            Some("boolean") => single.is_boolean(),
            _ => false,
        };
        if fits { vec![single].into() } else { value }
    }
}

fn is_whole(number: f64) -> bool {
    number.fract() == 0.0 && number.abs() <= MAX_WHOLE
}

fn number(text: &str, whole: bool) -> Option<Value> {
    let number: f64 = text.trim().parse().ok().filter(|number: &f64| number.is_finite())?;
    if is_whole(number) {
        return Some((number as i64).into());
    }
    if whole { None } else { serde_json::Number::from_f64(number).map(Value::Number) }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn object(properties: Value, extra: bool) -> Value {
        json!({"type": "object", "properties": properties, "additionalProperties": extra})
    }

    #[test]
    fn text_becomes_what_was_meant() {
        let schema = object(
            json!({
                "limit": {"type": "integer"}, "deep": {"type": "boolean"}, "tags": {"type": "array", "items": {"type": "string"}},
                "count": {"type": ["integer", "null"]}, "size": {"anyOf": [{"type": "number"}, {"type": "null"}]},
            }),
            false,
        );
        let given = json!({"limit": "20", "deep": "true", "tags": "a", "count": "2", "size": "1.5", "what": 1});
        let wanted = json!({"limit": 20, "deep": true, "tags": ["a"], "count": 2, "size": 1.5});
        assert_eq!(repair(given.clone(), &schema), wanted);
        assert_eq!(repair(given.to_string().into(), &schema), wanted);
        assert_eq!(
            repair(json!({"limit": "many", "tags": "[\"a\"]"}), &schema),
            json!({"limit": "many", "tags": ["a"]})
        );
    }

    #[test]
    fn nothing_is_left_out() {
        let mut schema = object(
            json!({"path": {"type": "string"}, "limit": {"type": "integer"}, "more": {"type": "object"}}),
            false,
        );
        assert_eq!(repair(json!({"path": null, "limit": {}, "more": {}}), &schema), json!({"more": {}}));
        schema["required"] = json!(["path"]);
        // Dropping the wrong name would hide what the model did wrong.
        assert_eq!(repair(json!({"file": "a"}), &schema), json!({"file": "a"}));
        assert_eq!(repair(json!({"path": null}), &schema), json!({"path": null}));
    }

    #[test]
    fn references() {
        let schema =
            json!({"type": "object", "properties": {"a": {"$ref": "#/$defs/n"}}, "$defs": {"n": {"type": "number"}}});
        assert_eq!(repair(json!({"a": "3"}), &schema), json!({"a": 3}));
    }
}
