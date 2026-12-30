//! Where a path given by the model leads, and whether that is still inside the project.

use std::path::{Component, Path, PathBuf};

use crate::permission::Wish;
use crate::run::Turn;

/// A path that a tool wants to touch.
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub path: PathBuf,
    /// The path that rules and messages use: relative inside the project, absolute outside.
    pub name: String,
    /// The folder outside the project that has to be approved first.
    pub outside: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Folder,
    File,
    /// Whatever is there.
    Any,
}

/// Works out `..` and `.` without looking at the disk.
pub fn tidy(path: &Path) -> PathBuf {
    let mut tidy = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => drop(tidy.pop()),
            part => tidy.push(part),
        }
    }
    tidy
}

impl Target {
    pub fn new(turn: &Turn, path: impl AsRef<Path>, base: &Path, kind: Kind) -> Self {
        let path = path.as_ref();
        let path = match path.strip_prefix("~") {
            Ok(rest) => turn.engine.paths.home.join(rest),
            Err(_) => base.join(path),
        };
        let path = tidy(&path);
        let (here, project) = (turn.here(), &turn.project.directory);
        if path.starts_with(here) || (project != Path::new("/") && path.starts_with(project)) {
            let name = match crate::project::relative(here, &path) {
                name if name.is_empty() => ".".to_owned(),
                name => name,
            };
            return Self { path, name, outside: None };
        }
        let folder = kind == Kind::Folder || (kind == Kind::Any && path.is_dir());
        let outside = if folder { path.clone() } else { path.parent().unwrap_or(&path).to_owned() };
        Self { name: path.to_string_lossy().into_owned(), path, outside: Some(outside) }
    }
}

/// The question whether these places outside the project may be touched, if there are any.
pub fn outside(targets: &[Target]) -> Option<Wish<'static>> {
    let mut wish = Wish { action: "external_directory", ..Wish::default() };
    for folder in targets.iter().filter_map(|target| target.outside.as_ref()) {
        let everything = |folder: &Path| folder.join("*").to_string_lossy().into_owned();
        let resource = everything(folder);
        if !wish.resources.contains(&resource) {
            // Who trusts one folder of another project trusts all of it.
            let project = folder.ancestors().find(|folder| folder.join(".git").exists());
            wish.save.push(project.map_or_else(|| resource.clone(), everything));
            wish.resources.push(resource);
        }
    }
    (!wish.resources.is_empty()).then_some(wish)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_tidied() {
        assert_eq!(tidy(Path::new("/a/./b/../c")), Path::new("/a/c"));
        assert_eq!(tidy(Path::new("/../a")), Path::new("/a"));
    }
}
