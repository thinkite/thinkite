//! Lets the user look for a folder on this computer, from its own window or from another device.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::project::Location;
use crate::sort::by_name;

/// The folder that a person means by `path`, which begins at their home unless it says otherwise.
pub fn place(home: &Path, path: &str) -> PathBuf {
    let path = if path == "~" { "" } else { path.strip_prefix("~/").unwrap_or(path) };
    Location::new(home.join(path)).directory.into()
}

/// What is in a folder: folders first, and links to folders are folders.
pub fn list(folder: &Path, files: bool, hidden: bool) -> std::io::Result<Vec<Value>> {
    let mut found = BTreeMap::<_, Vec<_>>::new();
    for entry in folder.read_dir()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let kind = entry.file_type()?;
        let is_file = !(kind.is_dir() || kind.is_symlink() && entry.path().is_dir());
        if (files || !is_file) && (hidden || !name.starts_with('.')) {
            found.entry(is_file).or_default().push(name);
        }
    }
    let mut entries = vec![];
    for (is_file, mut names) in found {
        names.sort_by(|a, b| by_name(a, b));
        let kind = if is_file { "file" } else { "directory" };
        entries.extend(names.iter().map(|name| json!({"name": name, "path": folder.join(name), "kind": kind})));
    }
    Ok(entries)
}
