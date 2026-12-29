//! Lists sessions page by page.

use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use rusqlite::types::Value as Sql;
use rusqlite::{Connection, params_from_iter};
use serde::{Deserialize, Deserializer, Serialize};
use serde_with::skip_serializing_none;

use super::{Session, session, session_id};
use crate::error::{Error, Result};

const PAGE: i64 = 50;

#[derive(Debug, Deserialize)]
pub struct Paging {
    #[serde(default, deserialize_with = "positive")]
    limit: Option<i64>,
    /// Where a page starts. It carries the filters of the first page, which then replace those of the request.
    cursor: Option<String>,
}

impl Paging {
    pub fn first(limit: i64) -> Self {
        Self { limit: Some(limit), cursor: None }
    }
}

#[skip_serializing_none]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Filter {
    order: Option<Order>,
    search: Option<String>,
    /// A session ID, or `null` for sessions without a parent.
    #[serde(rename = "parentID", default, deserialize_with = "parent")]
    parent: Option<String>,
    archived: Option<Archived>,
    directory: Option<String>,
    project: Option<String>,
    subpath: Option<String>,
}

impl Filter {
    /// The sessions the user has in view, of one project or of all.
    pub fn in_view(project: Option<String>, search: Option<String>) -> Self {
        let (parent, archived) = (Some("null".to_owned()), Some(Archived::False));
        Self { order: None, search, parent, archived, directory: None, project, subpath: None }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = r#""asc" | "desc""#, rename_all = "lowercase")]
enum Order {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename = r#""true" | "false""#, rename_all = "lowercase")]
enum Archived {
    True,
    False,
}

#[derive(Debug, Serialize, Deserialize)]
struct Cursor {
    #[serde(flatten)]
    filter: Filter,
    anchor: Anchor,
}

/// The session a page lies before or after.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Anchor {
    id: String,
    time: i64,
    direction: Direction,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Previous,
    Next,
}

#[derive(Debug, Serialize)]
pub struct Page {
    pub data: Vec<Session>,
    cursor: Around,
}

/// Where the neighbouring pages start. An empty page has no neighbours.
#[derive(Debug, Serialize)]
struct Around {
    previous: Option<String>,
    next: Option<String>,
}

impl Cursor {
    fn encode(&self) -> Result<String> {
        Ok(BASE64_URL_SAFE_NO_PAD.encode(serde_json::to_vec(self)?))
    }

    fn decode(text: &str) -> Result<Self> {
        let json =
            BASE64_URL_SAFE_NO_PAD.decode(text.trim_end_matches('=')).map_err(|_| Error::Cursor("Invalid cursor"))?;
        serde_json::from_slice(&json).map_err(|_| Error::Cursor("Invalid cursor"))
    }
}

pub fn list(db: &Connection, filter: Filter, paging: Paging) -> Result<Page> {
    let (filter, anchor) = match paging.cursor.as_deref().map(Cursor::decode).transpose()? {
        Some(cursor) => (cursor.filter, Some(cursor.anchor)),
        None => (filter, None),
    };
    let backwards = anchor.as_ref().is_some_and(|anchor| anchor.direction == Direction::Previous);
    // A page before the anchor is read in the opposite order and then turned around.
    let ascending = (filter.order == Some(Order::Asc)) != backwards;

    let mut wanted = Conditions::default();
    if let Some(directory) = &filter.directory {
        wanted.add("directory = ?", [directory.clone().into()]);
    } else if let Some(project) = &filter.project {
        wanted.add("project_id = ?", [project.clone().into()]);
        if let Some(subpath) = &filter.subpath {
            wanted.add("ifnull(path, '') = ?", [subpath.clone().into()]);
        }
    }
    match filter.parent.as_deref() {
        Some("null") => wanted.add("parent_id IS NULL", []),
        Some(parent) => wanted.add("parent_id = ?", [parent.to_owned().into()]),
        None => {}
    }
    match filter.archived {
        Some(Archived::True) => wanted.add("time_archived IS NOT NULL", []),
        Some(Archived::False) => wanted.add("time_archived IS NULL", []),
        None => {}
    }
    if let Some(search) = filter.search.as_deref().filter(|search| !search.is_empty()) {
        wanted.add("lower_all(title) LIKE ?", [format!("%{}%", search.to_lowercase()).into()]);
    }
    if let Some(anchor) = &anchor {
        let after = if ascending { "(time_updated, id) > (?, ?)" } else { "(time_updated, id) < (?, ?)" };
        wanted.add(after, [anchor.time.into(), anchor.id.clone().into()]);
    }

    let direction = if ascending { "ASC" } else { "DESC" };
    let sql = format!(
        "SELECT * FROM session_v2 WHERE {} ORDER BY time_updated {direction}, id {direction} LIMIT ?",
        wanted.sql()
    );
    wanted.values.push(paging.limit.unwrap_or(PAGE).into());
    let mut statement = db.prepare_cached(&sql)?;
    let rows = statement.query_map(params_from_iter(wanted.values), session)?;
    let mut data = rows.collect::<Result<Vec<_>, _>>()?;
    if backwards {
        data.reverse();
    }

    let cursor = |session: Option<&Session>, direction| {
        let Some(session) = session else { return Ok(None) };
        let anchor = Anchor { id: session.id.clone(), time: session.time.updated, direction };
        Cursor { filter: filter.clone(), anchor }.encode().map(Some)
    };
    let cursor =
        Around { previous: cursor(data.first(), Direction::Previous)?, next: cursor(data.last(), Direction::Next)? };
    Ok(Page { data, cursor })
}

/// The folders of all sessions, with the time of their newest one.
pub fn folders(db: &Connection) -> Result<Vec<(String, i64)>> {
    let sql = "SELECT directory, max(time_updated) AS time FROM session_v2 WHERE parent_id IS NULL
        GROUP BY directory ORDER BY time DESC LIMIT 50";
    let mut statement = db.prepare_cached(sql)?;
    Ok(statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?)
}

#[derive(Default)]
struct Conditions {
    parts: Vec<&'static str>,
    values: Vec<Sql>,
}

impl Conditions {
    fn add<const N: usize>(&mut self, part: &'static str, values: [Sql; N]) {
        self.parts.push(part);
        self.values.extend(values);
    }

    fn sql(&self) -> String {
        if self.parts.is_empty() { "true".to_owned() } else { self.parts.join(" AND ") }
    }
}

/// A whole number above zero. An empty text counts as zero.
/// A whole number greater than 0.
pub fn positive<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    match integer(input)? {
        ..=0 => Err(serde::de::Error::custom("Expected a value greater than 0")),
        number => Ok(Some(number)),
    }
}

/// The same, but only up to 200 and in other words. This is what the list of messages takes.
pub fn up_to_200<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    let refuse = |what| Err(serde::de::Error::custom(format!("Expected a value {what}")));
    match integer(input)? {
        ..=0 => refuse("greater than or equal to 1"),
        201.. => refuse("less than or equal to 200"),
        number => Ok(Some(number)),
    }
}

/// A whole number that is not negative.
pub fn natural<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    match integer(input)? {
        ..0 => Err(serde::de::Error::custom("Expected a value greater than or equal to 0")),
        number => Ok(Some(number)),
    }
}

/// A point in time.
pub fn millis<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    integer(input).map(Some)
}

fn integer<'de, D: Deserializer<'de>>(input: D) -> Result<i64, D::Error> {
    let text = String::deserialize(input)?;
    let number = if text.trim().is_empty() { Some(0.0) } else { text.trim().parse::<f64>().ok() };
    let number = number.filter(|number| number.fract() == 0.0 && number.abs() < 2f64.powi(53));
    number.map(|number| number as i64).ok_or_else(|| serde::de::Error::custom("Expected an integer"))
}

fn parent<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    use serde::de::IntoDeserializer;
    match String::deserialize(input)? {
        none if none == "null" => Ok(Some(none)),
        id => session_id(IntoDeserializer::<D::Error>::into_deserializer(id)).map(Some),
    }
}
