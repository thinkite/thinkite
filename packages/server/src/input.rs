//! Reads request bodies and queries into typed structs, and says exactly what does not fit and where.
//!
//! Any `#[derive(Deserialize)]` type works. The names in the messages come from `#[serde(rename = "…")]` on the type,
//! so `struct Model` renamed to `Model.Ref` is reported as "Expected Model.Ref".

use std::fmt;

use serde::de::{self, DeserializeOwned, IntoDeserializer, Visitor};
use serde::forward_to_deserialize_any;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

const MAX_MESSAGE: usize = 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Mismatch {
    problem: Problem,
    /// The value may also be `null`.
    nullable: bool,
    /// From the innermost place outwards.
    path: Vec<Step>,
}

#[derive(Debug, Clone, PartialEq)]
enum Problem {
    /// A value of the wrong type; holds the name of the right one.
    Type(String),
    Other(String),
}

#[derive(Debug, Clone, PartialEq)]
enum Step {
    Key(String),
    Index(usize),
}

pub fn read<T: DeserializeOwned>(value: Value) -> Result<T, Mismatch> {
    T::deserialize(Input(value))
}

/// Tells a field that is `null` from one that is not there.
pub fn given<'de, D: Deserializer<'de>, T: Deserialize<'de>>(input: D) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(input).map(Some)
}

/// A size of something that has to be there.
pub fn positive<'de, D: Deserializer<'de>>(input: D) -> Result<u16, D::Error> {
    let number = i64::deserialize(input)?;
    let number = if number > 0 { Ok(number) } else { Err("Expected a value greater than 0") };
    number.map_err(serde::de::Error::custom).map(|number| u16::try_from(number).unwrap_or(u16::MAX))
}

/// Reads a query. A name that is given more than once becomes a list, which only fits where a list is wanted.
pub fn read_query<T: DeserializeOwned>(query: &str) -> Result<T, Mismatch> {
    let mut fields = Map::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        let value = Value::from(value);
        match fields.get_mut(key.as_ref()) {
            Some(Value::Array(values)) => values.push(value),
            Some(first) => *first = Value::from(vec![first.take(), value]),
            None => drop(fields.insert(key.into_owned(), value)),
        }
    }
    // There is no `null` in a query.
    read(fields.into()).map_err(|mismatch| Mismatch { nullable: false, ..mismatch })
}

impl Mismatch {
    fn expected(what: impl Into<String>) -> Self {
        Self { problem: Problem::Type(what.into()), nullable: false, path: vec![] }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self { problem: Problem::Other(message.into()), nullable: false, path: vec![] }
    }

    fn at(mut self, step: Step) -> Self {
        self.path.push(step);
        self
    }

    /// The place and the problem in one line, as a model reads it best.
    pub fn as_line(&self) -> String {
        let steps = self.path.iter().rev().map(|step| match step {
            Step::Key(key) => format!(".{key}"),
            Step::Index(index) => format!("[{index}]"),
        });
        let path: String = steps.collect();
        let problem = Self { path: vec![], nullable: false, ..self.clone() }.to_string();
        match path.trim_start_matches('.') {
            "" => format!("- root: {problem}"),
            path => format!("- {path}: {problem}"),
        }
    }

    fn or_null(self) -> Self {
        Self { nullable: self.nullable || self.path.is_empty(), ..self }
    }
}

impl fmt::Display for Mismatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.problem {
            Problem::Type(name) if self.nullable => write!(f, "Expected {name} | null")?,
            Problem::Type(name) => write!(f, "Expected {name}")?,
            Problem::Other(message) => write!(f, "{:.MAX_MESSAGE$}", message)?,
        }
        if !self.path.is_empty() {
            write!(f, "\n  at ")?;
        }
        for step in self.path.iter().rev() {
            match step {
                Step::Key(key) => write!(f, "[{}]", Value::from(key.as_str()))?,
                Step::Index(index) => write!(f, "[{index}]")?,
            }
        }
        Ok(())
    }
}

impl std::error::Error for Mismatch {}

impl de::Error for Mismatch {
    fn custom<T: fmt::Display>(message: T) -> Self {
        Self::other(message.to_string())
    }
    fn invalid_type(_: de::Unexpected, expected: &dyn de::Expected) -> Self {
        Self::expected(expected.to_string())
    }
    fn invalid_value(_: de::Unexpected, expected: &dyn de::Expected) -> Self {
        Self::expected(expected.to_string())
    }
    fn missing_field(field: &'static str) -> Self {
        Self::other("Missing key").at(Step::Key(field.to_owned()))
    }
}

struct Input(Value);

impl IntoDeserializer<'_, Mismatch> for Input {
    type Deserializer = Self;
    fn into_deserializer(self) -> Self {
        self
    }
}

/// Reads one plain type and names it when the value is something else.
macro_rules! plain {
    ($($method:ident $name:literal $pattern:pat => $visit:expr;)*) => {$(
        fn $method<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Mismatch> {
            let visit: fn(V, Value) -> Option<Result<V::Value, Mismatch>> = $visit;
            visit(visitor, self.0).unwrap_or_else(|| Err(Mismatch::expected($name)))
        }
    )*};
}

impl<'de> de::Deserializer<'de> for Input {
    type Error = Mismatch;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Mismatch> {
        match self.0 {
            Value::Null => visitor.visit_unit(),
            Value::Bool(value) => visitor.visit_bool(value),
            Value::Number(value) => number(visitor, &value),
            Value::String(value) => visitor.visit_string(value),
            Value::Array(items) => visitor.visit_seq(Items(items.into_iter().enumerate())),
            Value::Object(map) => visitor.visit_map(Fields::new(map)),
        }
    }

    plain! {
        deserialize_bool "boolean" _ => |v, x| Some(v.visit_bool(x.as_bool()?));
        deserialize_string "string" _ => |v, x| match x { Value::String(s) => Some(v.visit_string(s)), _ => None };
        deserialize_str "string" _ => |v, x| match x { Value::String(s) => Some(v.visit_string(s)), _ => None };
        deserialize_i64 "number" _ => |v, x| Some(v.visit_i64(x.as_f64()? as i64));
        deserialize_f64 "number" _ => |v, x| Some(v.visit_f64(x.as_f64()?));
        deserialize_map "object" _ => |v, x| match x { Value::Object(m) => Some(v.visit_map(Fields::new(m))), _ => None };
        deserialize_seq "array" _ => |v, x| match x { Value::Array(a) => Some(v.visit_seq(Items(a.into_iter().enumerate()))), _ => None };
    }

    fn deserialize_struct<V: Visitor<'de>>(
        self,
        name: &'static str,
        _: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Mismatch> {
        match self.0 {
            Value::Object(map) => visitor.visit_map(Fields::new(map)),
            _ => Err(Mismatch::expected(name)),
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(self, name: &'static str, visitor: V) -> Result<V::Value, Mismatch> {
        visitor.visit_newtype_struct(self).map_err(|mismatch| match (&mismatch.problem, mismatch.path.is_empty()) {
            (Problem::Type(_), true) => Mismatch::expected(name),
            _ => mismatch,
        })
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        name: &'static str,
        variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Mismatch> {
        match self.0 {
            Value::String(value) if variants.contains(&value.as_str()) => visitor.visit_enum(value.into_deserializer()),
            _ => Err(Mismatch::expected(name)),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Mismatch> {
        match self.0 {
            Value::Null => visitor.visit_none(),
            _ => visitor.visit_some(self).map_err(Mismatch::or_null),
        }
    }

    forward_to_deserialize_any! {
        i8 i16 i32 i128 u8 u16 u32 u64 u128 f32 char bytes byte_buf unit unit_struct tuple tuple_struct identifier
        ignored_any
    }
}

fn number<'de, V: Visitor<'de>>(visitor: V, value: &serde_json::Number) -> Result<V::Value, Mismatch> {
    match (value.as_i64(), value.as_u64()) {
        (Some(value), _) => visitor.visit_i64(value),
        (_, Some(value)) => visitor.visit_u64(value),
        _ => visitor.visit_f64(value.as_f64().unwrap_or_default()),
    }
}

struct Items(std::iter::Enumerate<std::vec::IntoIter<Value>>);

impl<'de> de::SeqAccess<'de> for Items {
    type Error = Mismatch;
    fn next_element_seed<T: de::DeserializeSeed<'de>>(&mut self, seed: T) -> Result<Option<T::Value>, Mismatch> {
        let Some((index, value)) = self.0.next() else { return Ok(None) };
        seed.deserialize(Input(value)).map(Some).map_err(|mismatch| mismatch.at(Step::Index(index)))
    }
}

struct Fields {
    rest: serde_json::map::IntoIter,
    current: Option<(String, Value)>,
}

impl Fields {
    fn new(map: Map<String, Value>) -> Self {
        Self { rest: map.into_iter(), current: None }
    }
}

impl<'de> de::MapAccess<'de> for Fields {
    type Error = Mismatch;
    fn next_key_seed<K: de::DeserializeSeed<'de>>(&mut self, seed: K) -> Result<Option<K::Value>, Mismatch> {
        self.current = self.rest.next();
        self.current.as_ref().map(|(key, _)| seed.deserialize(key.clone().into_deserializer())).transpose()
    }
    fn next_value_seed<T: de::DeserializeSeed<'de>>(&mut self, seed: T) -> Result<T::Value, Mismatch> {
        let (key, value) = self.current.take().expect("a key is read before its value");
        seed.deserialize(Input(value)).map_err(|mismatch| mismatch.at(Step::Key(key)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Debug, Deserialize)]
    #[serde(rename = "Color")]
    enum Color {
        #[serde(rename = "red")]
        Red,
    }
    #[derive(Debug, Deserialize)]
    #[serde(rename = "Shape")]
    #[allow(dead_code)]
    struct Shape {
        color: Color,
        sides: i64,
    }
    #[derive(Debug, Deserialize)]
    #[serde(rename = "object")]
    #[allow(dead_code)]
    struct Body {
        name: Option<String>,
        shapes: Option<Vec<Shape>>,
    }

    fn message(value: Value) -> String {
        read::<Body>(value).unwrap_err().to_string()
    }

    #[test]
    fn says_what_does_not_fit_and_where() {
        assert_eq!(message(json!([])), "Expected object");
        assert_eq!(message(json!({"name": 5})), "Expected string | null\n  at [\"name\"]");
        assert_eq!(message(json!({"shapes": [5]})), "Expected Shape\n  at [\"shapes\"][0]");
        assert_eq!(message(json!({"shapes": [{"sides": 3}]})), "Missing key\n  at [\"shapes\"][0][\"color\"]");
        assert_eq!(message(json!({"shapes": [{"color": "blue"}]})), "Expected Color\n  at [\"shapes\"][0][\"color\"]");
    }

    #[test]
    fn null_and_unknown_fields_are_ignored() {
        assert!(read::<Body>(json!({"name": null, "extra": 1})).unwrap().name.is_none());
    }
}
