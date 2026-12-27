//! Which settings files count for a folder, and how their text becomes settings.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;

use jsonc_parser::ParseOptions;
use regex::{Captures, Regex};
use serde_json::Value;

use super::{Entry, Settings};
use crate::git::real;
use crate::paths::Paths;
use crate::project::GLOBAL;
use crate::switches::Switches;

pub const NAMES: [&str; 2] = ["thinkite.json", "thinkite.jsonc"];
const HIDDEN: &str = ".thinkite";

/// JSON with comments and commas at the end, but nothing beyond that.
pub const SYNTAX: ParseOptions = ParseOptions {
    allow_comments: true,
    allow_trailing_commas: true,
    allow_loose_object_property_names: false,
    allow_missing_commas: false,
    allow_single_quoted_strings: false,
    allow_hexadecimal_numbers: false,
    allow_unary_plus_numbers: false,
    allow_bare_decimal_point_numbers: false,
    allow_non_finite_numbers: false,
    allow_extended_string_escapes: false,
};

/// When a file was last changed and how long it is, or nothing when it is not there.
pub type Stamp = Option<(SystemTime, u64)>;

pub fn stamp(file: &Path) -> Stamp {
    let info = fs::metadata(file).ok()?;
    // The time of a folder changes with every file in it, which says nothing about the settings.
    let time = if info.is_dir() { SystemTime::UNIX_EPOCH } else { info.modified().ok()? };
    Some((time, info.len() * u64::from(info.is_file())))
}

/// The places to look, least important first. Not all of them exist.
#[derive(Debug, Clone)]
pub struct Files {
    home: PathBuf,
    /// The user's folder.
    global: PathBuf,
    switches: Switches,
    /// The folder of the session. Settings that are given directly mean their paths from there.
    here: PathBuf,
    /// Files next to the code, from the top folder down.
    direct: Vec<PathBuf>,
    /// `.thinkite` folders, from the top folder down.
    hidden: Vec<PathBuf>,
    /// The user's own folder for this project.
    own: Option<PathBuf>,
}

impl Files {
    pub fn new(paths: &Paths, directory: &Path, project: &str) -> Self {
        let global = real(&paths.config);
        // The user's folder has its own settings and takes nothing from the folders above it.
        let levels = match paths.switches.project {
            true if real(directory) == global => 1,
            true => usize::MAX,
            false => 0,
        };
        let mut folders: Vec<_> = directory.ancestors().take(levels).collect();
        folders.reverse();
        // The user's files come first already.
        let own = |file: &PathBuf| real(file) == global || real(file).parent() == Some(&global);
        let direct = folders.iter().flat_map(|folder| NAMES.map(|name| folder.join(name)));
        let hidden = folders.iter().map(|folder| folder.join(HIDDEN));
        Self {
            home: paths.home.clone(),
            global: paths.config.clone(),
            direct: direct.filter(|file| !own(file)).collect(),
            hidden: hidden.filter(|folder| !own(folder)).collect(),
            own: (paths.switches.project && project != GLOBAL).then(|| paths.config.join("project").join(project)),
            switches: paths.switches.clone(),
            here: directory.to_owned(),
        }
    }

    /// Reads everything that is there and notes in `read` which files the result depends on.
    pub fn load(&self, read: &mut Vec<(PathBuf, Stamp)>) -> Vec<Entry> {
        let mut entries = self.folder(&self.global, read);
        entries.extend(self.switches.file.iter().chain(&self.direct).filter_map(|file| self.file(file, read)));
        let mut add = |entries: &mut Vec<_>, folder: &PathBuf| {
            read.push((folder.clone(), stamp(folder)));
            if folder.is_dir() {
                entries.extend(self.folder(folder, read));
            }
        };
        self.hidden.iter().for_each(|folder| add(&mut entries, folder));
        let above = self.switches.content.as_ref().and_then(|text| {
            let place = self.here.join("THINKITE_CONFIG_CONTENT");
            settings(&self.fill_in(text, &place, &mut vec![]), &place)
        });
        let above = above.map(|info| Entry::Document { path: None, info });
        entries.extend(above.clone());
        if let Some(own) = self.own.as_ref().filter(|_| self.switches.is_wanted("project_overlay", &entries)) {
            entries.truncate(entries.len() - usize::from(above.is_some()));
            add(&mut entries, own);
            entries.extend(above);
        }
        entries
    }

    /// The existing folders in which a change can matter.
    pub fn watched<'a>(&self, read: impl Iterator<Item = &'a Path>) -> Vec<PathBuf> {
        let mut places: Vec<_> = read.filter_map(Path::parent).filter(|place| place.is_dir()).map(real).collect();
        places.sort();
        places.dedup();
        places
    }

    fn folder(&self, folder: &Path, read: &mut Vec<(PathBuf, Stamp)>) -> Vec<Entry> {
        let documents = NAMES.iter().filter_map(|name| self.file(&folder.join(name), read));
        documents.chain([Entry::Directory { path: folder.to_owned() }]).collect()
    }

    fn file(&self, file: &Path, read: &mut Vec<(PathBuf, Stamp)>) -> Option<Entry> {
        read.push((file.to_owned(), stamp(file)));
        let text = fs::read_to_string(file).ok()?;
        let info = settings(&self.fill_in(&text, file, read), file)?;
        Some(Entry::Document { path: Some(file.to_owned()), info })
    }

    /// Puts in the values of `{env:NAME}` and `{file:path}`. What does not exist becomes empty.
    fn fill_in(&self, text: &str, source: &Path, read: &mut Vec<(PathBuf, Stamp)>) -> String {
        static ENV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{env:([^}]+)\}").unwrap());
        static FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^(\s*//.*)|\{file:([^}]+)\}").unwrap());
        let value = |name: &str| std::env::var(name).unwrap_or_default();
        let mut files = |text: &str| {
            let fill = |found: &Captures| {
                let Some(name) = found.get(2) else { return found[0].to_owned() };
                let path = match name.as_str().strip_prefix("~/") {
                    Some(rest) => self.home.join(rest),
                    None => source.parent().unwrap_or(source).join(name.as_str()),
                };
                read.push((path.clone(), stamp(&path)));
                quoted(fs::read_to_string(&path).unwrap_or_default().trim())
            };
            FILE.replace_all(text, fill).into_owned()
        };
        // A variable may hold a piece of JSON. Only when that breaks the file is it meant as plain text.
        let raw = files(&ENV.replace_all(text, |found: &Captures| value(&found[1])));
        if !text.contains("{env:") || parse(&raw).is_ok() {
            return raw;
        }
        files(&ENV.replace_all(text, |found: &Captures| quoted(&value(&found[1]))))
    }
}

fn settings(text: &str, source: &Path) -> Option<Box<Settings>> {
    match parse(text) {
        Ok(value @ Value::Object(_)) => Settings::read(value).ok().map(Box::new),
        broken => {
            tracing::warn!(source = %source.display(), error = ?broken.err(), "left out broken settings");
            None
        }
    }
}

/// `text` the way it stands between the quotes of a JSON string.
fn quoted(text: &str) -> String {
    let json = Value::from(text).to_string();
    json[1..json.len() - 1].to_owned()
}

fn parse(text: &str) -> Result<Value, jsonc_parser::errors::ParseError> {
    jsonc_parser::parse_to_serde_value(text, &SYNTAX)
}
