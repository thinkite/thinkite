//! The tools that a script can look up, list and call by their names.

use std::sync::OnceLock;

use indexmap::IndexMap;
use psychoscript::Failure;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use super::signature::{expression, long};
use super::words::{Index, Texts};
use crate::input;
use crate::permission::never;
use crate::run::Turn;
use crate::tool::mcp::{LIST, READ, Scripted};

const LIMIT: usize = 10;
const HINT: &str = "Use search to find available tools.";

struct Known {
    namespace: String,
    name: String,
    tool: Scripted,
}

pub struct Catalog {
    /// In the order of their paths.
    tools: Vec<Known>,
    /// The names in each namespace, in the order in which the servers were set up.
    names: IndexMap<String, Vec<String>>,
    index: OnceLock<Index>,
}

#[derive(Default, Deserialize)]
#[serde(rename = "object")]
struct Query {
    #[serde(default)]
    query: String,
    namespace: Option<String>,
    #[serde(default, deserialize_with = "positive")]
    limit: Option<usize>,
    #[serde(default, deserialize_with = "natural")]
    offset: usize,
}

fn number<'de, D: Deserializer<'de>>(input: D, least: i64, expected: &str) -> Result<usize, D::Error> {
    let number = f64::deserialize(input)?;
    let refuse = |expected: &str| Err(serde::de::Error::custom(format!("Expected {expected}")));
    match number {
        _ if number.fract() != 0.0 => refuse("an integer"),
        _ if number < least as f64 => refuse(expected),
        _ => Ok(number as usize),
    }
}

fn positive<'de, D: Deserializer<'de>>(input: D) -> Result<Option<usize>, D::Error> {
    number(input, 1, "a value greater than 0").map(Some)
}

fn natural<'de, D: Deserializer<'de>>(input: D) -> Result<usize, D::Error> {
    number(input, 0, "a value greater than or equal to 0")
}

/// What a search takes, for the books. Whatever else a script passes is ignored.
pub fn known(mut input: Value) -> Value {
    if let Some(fields) = input.as_object_mut() {
        fields.retain(|name, _| matches!(&**name, "query" | "namespace" | "limit" | "offset"));
    }
    input
}

fn unknown(message: String, hint: impl Into<Option<String>>) -> Failure {
    Failure::new("UnknownTool", message).suggestions(hint.into())
}

/// `a, b, or c`
fn either(mut names: Vec<String>) -> String {
    match names.len() {
        0 | 1 => names.pop().unwrap_or_default(),
        2 => names.join(" or "),
        _ => {
            let last = names.pop().unwrap_or_default();
            format!("{}, or {last}", names.join(", "))
        }
    }
}

impl Known {
    fn path(&self) -> String {
        format!("{}.{}", self.namespace, self.name)
    }

    fn expression(&self) -> String {
        expression([&*self.namespace, &*self.name])
    }

    fn signature(&self) -> String {
        let schema = self.tool.schema();
        // A tool without any input is called without any.
        let input = Some(long(&schema)).filter(|input| input != "{}").unwrap_or_default();
        format!("{}({input}): Promise<{}>", self.expression(), long(&self.tool.output_schema()))
    }

    fn shown(&self) -> Value {
        json!({"path": self.expression(), "description": self.tool.description(), "signature": self.signature()})
    }
}

impl Catalog {
    pub fn new(turn: &Turn) -> Self {
        let resources = [("list_mcp_resources", LIST, Scripted::List), ("read_mcp_resource", READ, Scripted::Read)];
        let resources = resources.into_iter().filter(|(_, id, _)| !never(&turn.rules, id));
        let resources = resources.map(|(name, _, tool)| ("thinkite".to_owned(), name.to_owned(), tool));
        let offered = turn.offered.iter().filter(|tool| !tool.direct);
        let offered = offered.map(|tool| (tool.namespace(), tool.short_name(), Scripted::Offered(tool.clone())));
        // Of two tools with the same name the last one counts.
        let mut spaces: IndexMap<String, IndexMap<String, Scripted>> = IndexMap::new();
        for (namespace, name, tool) in resources.chain(offered) {
            spaces.entry(namespace).or_default().insert(name, tool);
        }
        let names = spaces.iter().map(|(space, tools)| (space.clone(), tools.keys().cloned().collect())).collect();
        let known = |(namespace, tools): (String, IndexMap<String, Scripted>)| {
            tools.into_iter().map(move |(name, tool)| Known { namespace: namespace.clone(), name, tool })
        };
        let mut tools: Vec<_> = spaces.into_iter().flat_map(known).collect();
        tools.sort_by_cached_key(Known::path);
        Self { tools, names, index: OnceLock::new() }
    }

    pub fn find(&self, path: &[&str]) -> Option<&Scripted> {
        let [namespace, name] = path else { return None };
        let known = self.tools.iter().find(|tool| tool.namespace == *namespace && tool.name == *name)?;
        Some(&known.tool)
    }

    pub fn is_namespace(&self, name: &str) -> bool {
        self.names.contains_key(name)
    }

    /// The names below a path.
    pub fn keys(&self, path: &[&str]) -> Result<Vec<String>, Failure> {
        match path {
            [] => Ok(self.names.keys().cloned().collect()),
            [namespace] if self.is_namespace(namespace) => Ok(self.names[*namespace].clone()),
            path if self.find(path).is_some() => Ok(vec![]),
            path => Err(unknown(format!("Unknown tool namespace '{}'.", path.join(".")), None)),
        }
    }

    /// The tools that fit the words, best first. Without any words all of them.
    fn rank(&self, words: &str, in_scope: impl Fn(&Known) -> bool) -> Vec<&Known> {
        let index = self.index.get_or_init(|| {
            let schemas: Vec<_> = self.tools.iter().map(|tool| tool.tool.schema()).collect();
            let texts = self.tools.iter().zip(&schemas).map(|(tool, schema)| Texts {
                namespace: &tool.namespace,
                name: &tool.name,
                description: tool.tool.description(),
                namespace_description: tool.tool.namespace_description(),
                parameters: schema["properties"].as_object().into_iter().flatten().map(|(name, _)| &**name).collect(),
            });
            Index::new(&texts.collect::<Vec<_>>())
        });
        let fits = |tool: usize| in_scope(&self.tools[tool]);
        let found =
            index.find(words, fits).unwrap_or_else(|| (0..self.tools.len()).filter(|tool| fits(*tool)).collect());
        found.into_iter().map(|tool| &self.tools[tool]).collect()
    }

    /// Why there is no tool at `path`, and what may have been meant.
    pub fn miss(&self, path: &[&str]) -> Failure {
        let name = path.join(".");
        let [namespace, rest @ ..] = path else {
            return unknown("Tool '' is not callable.".to_owned(), HINT.to_owned());
        };
        if !self.is_namespace(namespace) || !rest.is_empty() {
            let inside = self.is_namespace(namespace).then_some(*namespace);
            let words = if inside.is_some() { rest.join(" ") } else { name.clone() };
            let in_scope = |tool: &Known| inside.is_none_or(|namespace| tool.namespace == namespace);
            let message = match self.rank(&words, in_scope).first() {
                Some(closest) => format!("Unknown tool '{name}'. Did you mean {}?", closest.expression()),
                None => format!("Unknown tool '{name}'."),
            };
            return unknown(message, HINT.to_owned());
        }
        let ranked = self.rank(namespace, |tool| tool.namespace == *namespace);
        let under: Vec<_> = self.tools.iter().filter(|tool| tool.namespace == *namespace).collect();
        let others = under.iter().filter(|tool| !ranked.iter().any(|ranked| ranked.name == tool.name));
        let shown: Vec<_> = ranked.iter().chain(others).take(3).map(|tool| tool.expression()).collect();
        let hint = match under.len() - shown.len() {
            0 => HINT.to_owned(),
            more => format!("{more} more under '{name}'. Use search({{ namespace: \"{name}\" }}) to list them."),
        };
        let choice = either(shown);
        unknown(format!("Tool '{name}' is not callable, it is a namespace. Did you mean {choice}?"), hint)
    }

    /// What `search` gives a script.
    pub fn search(&self, input: &Value) -> Result<Value, Failure> {
        let Query { query, namespace, limit, offset } = input::read(input.clone()).map_err(|mismatch| {
            let hint = "Pass search a query string or an object, such as search(\"issues\") or search({ namespace: \
                        \"github\" }).";
            let message = format!("Invalid input for tool 'search': SchemaError({mismatch})");
            Failure::new("InvalidToolInput", message).suggestions([hint])
        })?;
        let namespace = namespace.as_deref().filter(|name| *name != "tools");
        let namespace = namespace.map(|name| name.strip_prefix("tools.").unwrap_or(name));
        let query = query.trim();
        let words = query.strip_prefix("tools.").unwrap_or(query);
        let in_scope = |tool: &Known| namespace.is_none_or(|name| tool.namespace == name || tool.path() == name);
        let is_meant = |tool: &&Known| tool.path() == words || tool.expression() == query;
        if let Some(exact) = self.tools.iter().filter(|tool| in_scope(tool)).find(is_meant) {
            return Ok(page(vec![exact], None, 0));
        }
        Ok(page(self.rank(words, in_scope), limit, offset))
    }
}

fn page(found: Vec<&Known>, limit: Option<usize>, offset: usize) -> Value {
    let items: Vec<_> = found.iter().skip(offset).take(limit.unwrap_or(LIMIT)).map(|tool| tool.shown()).collect();
    let remaining = found.len().saturating_sub(offset + items.len());
    let next = (remaining > 0).then(|| json!({"offset": offset + items.len()}));
    json!({"items": items, "remaining": remaining, "next": next})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_of_names() {
        let names = |names: &[&str]| either(names.iter().map(|name| (*name).to_owned()).collect());
        assert_eq!([names(&["a"]), names(&["a", "b"]), names(&["a", "b", "c"])], ["a", "a or b", "a, b, or c"]);
    }
}
