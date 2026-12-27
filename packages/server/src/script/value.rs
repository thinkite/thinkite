//! Carries values from a script to a tool.

use psychoscript::{Failure, HostError, HostString, HostValue, TypedKind};
use serde_json::{Map, Value};

fn text(text: &HostString) -> String {
    text.to_string_lossy().into_owned()
}

fn refuse(what: &str, instead: &str) -> Failure {
    Failure::new("InvalidDataValue", format!("{what} cannot cross to a tool; pass {instead}."))
}

/// The value as `JSON.stringify` would write it, except where that would silently lose what the model meant.
/// `None` for what JSON leaves out.
pub fn json(value: &HostValue) -> Result<Option<Value>, Failure> {
    let list = |items: &mut dyn Iterator<Item = Option<&HostValue>>| -> Result<Option<Value>, Failure> {
        let item = |item: Option<&HostValue>| Ok(item.map(json).transpose()?.flatten().unwrap_or_default());
        Ok(Some(Value::Array(items.map(item).collect::<Result<_, Failure>>()?)))
    };
    Ok(match value {
        HostValue::Array(items) => list(&mut items.iter().map(Option::as_ref))?,
        HostValue::Set(items) => list(&mut items.iter().map(Some))?,
        HostValue::Object(fields) => Some(object(fields)?.into()),
        HostValue::Error(error) => {
            let mut all: Map<String, Value> = [("name", &error.name), ("message", &error.message)]
                .map(|(key, of)| (key.into(), text(of).into()))
                .into_iter()
                .collect();
            all.extend(object(&error.fields)?);
            Some(all.into())
        }
        HostValue::SearchParams(pairs) => Some(query(pairs).into()),
        HostValue::Headers(pairs) => {
            Some(pairs.iter().map(|(name, value)| (name.clone(), Value::from(value.as_str()))).collect())
        }
        HostValue::Bytes(_) => {
            return Err(refuse(
                "A Uint8Array",
                "text instead, e.g. `new TextDecoder().decode(bytes)` or `bytes.toBase64()`",
            ));
        }
        HostValue::TypedArray(array) => {
            return Err(match array.kind() {
                TypedKind::ArrayBuffer => refuse(
                    "An ArrayBuffer",
                    "text instead, e.g. `new TextDecoder().decode(buffer)` or `new Uint8Array(buffer).toBase64()`",
                ),
                kind => {
                    let name = array_name(kind);
                    let article = if name.starts_with('I') { "An" } else { "A" };
                    refuse(&format!("{article} {name}"), "plain values instead, e.g. `Array.from(values)`")
                }
            });
        }
        value => value.to_json(),
    })
}

fn object(fields: &[(HostString, HostValue)]) -> Result<Map<String, Value>, Failure> {
    let mut all = Map::new();
    for (key, value) in fields.iter().filter(|(key, _)| *key != "__proto__") {
        if let Some(value) = json(value)? {
            all.insert(text(key), value);
        }
    }
    Ok(all)
}

fn array_name(kind: TypedKind) -> &'static str {
    match kind {
        TypedKind::ArrayBuffer => "ArrayBuffer",
        TypedKind::DataView => "DataView",
        TypedKind::U8 => "Uint8Array",
        TypedKind::U8C => "Uint8ClampedArray",
        TypedKind::U16 => "Uint16Array",
        TypedKind::U32 => "Uint32Array",
        TypedKind::I8 => "Int8Array",
        TypedKind::I16 => "Int16Array",
        TypedKind::I32 => "Int32Array",
        TypedKind::F16 => "Float16Array",
        TypedKind::F32 => "Float32Array",
        TypedKind::F64 => "Float64Array",
        TypedKind::BigI64 => "BigInt64Array",
        TypedKind::BigU64 => "BigUint64Array",
    }
}

pub fn query(pairs: &[(String, String)]) -> String {
    url::form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish()
}

/// The one input of a tool. Without any it is an empty object.
pub fn input(tool: &str, arguments: &[HostValue]) -> Result<Value, Failure> {
    let mut inputs = arguments.iter().map(json).collect::<Result<Vec<_>, _>>()?;
    match inputs.len() {
        0 => Ok(Map::new().into()),
        1 => Ok(inputs.remove(0).unwrap_or_default()),
        _ => Err(Failure::new("InvalidToolInput", format!("Tool '{tool}' expects at most one input object."))),
    }
}

/// The value the way a script writes it into a text.
pub fn string(value: &HostValue) -> String {
    match value {
        HostValue::String(value) => text(value),
        HostValue::Url(address) => address.clone(),
        HostValue::SearchParams(pairs) => query(pairs),
        HostValue::Undefined => "undefined".to_owned(),
        HostValue::Array(items) => {
            items.iter().map(|item| item.as_ref().map(string).unwrap_or_default()).collect::<Vec<_>>().join(",")
        }
        value => match value.to_json() {
            Some(plain) if !plain.is_object() => plain.to_string(),
            _ => "[object Object]".to_owned(),
        },
    }
}

pub fn type_error(message: impl Into<String>) -> HostValue {
    HostError::named("TypeError", message.into()).into()
}
