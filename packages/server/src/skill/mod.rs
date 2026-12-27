//! Skills: instructions for a certain kind of task that the model only reads when it needs them.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use globset::Glob;
use ignore::WalkBuilder;
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::config::Entry;
use crate::markdown;
use crate::paths::{APP, Paths};

const FILE: &str = "SKILL.md";
/// How deep below a folder with skills they may lie.
const MAX_DEPTH: usize = 6;
/// How many of the files that belong to a skill are listed.
const MAX_FILES: usize = 10;
/// Tells the model how to change the settings.
const ABOUT_US: &str = "How Thinkite itself is set up: its settings files, MCP servers, skills, commands, agents, \
    permissions and instructions. Use this skill before you answer a question about Thinkite or change its settings.";
const IGNORED: [&str; 5] = ["node_modules", ".git", ".venv", "venv", "__pycache__"];

#[derive(Debug, Clone, PartialEq)]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// `false` if only the user can bring it up.
    autoinvoke: Option<bool>,
    file: PathBuf,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Head {
    name: Option<String>,
    description: Option<String>,
    metadata: Option<Value>,
    disable_model_invocation: Option<Value>,
}

/// All skills that count in a folder. Of two with the same ID the later one wins.
pub fn all(entries: &[Entry], paths: &Paths, here: &Path) -> IndexMap<String, Skill> {
    let found = folders(entries, paths, here).into_iter().flat_map(|folder| {
        let read = |file: PathBuf| read(&folder, file);
        files(&folder).into_iter().filter_map(read).collect::<Vec<_>>()
    });
    [about_us(paths)].into_iter().chain(found).map(|skill| (skill.id.clone(), skill)).collect()
}

/// The one skill that comes with the server. There is no such file.
fn about_us(paths: &Paths) -> Skill {
    let state = paths.registration.parent().unwrap_or(&paths.data);
    let place = |folder: &Path| folder.to_string_lossy().into_owned();
    Skill {
        id: "thinkite".to_owned(),
        name: "Thinkite".to_owned(),
        description: Some(ABOUT_US.to_owned()),
        autoinvoke: None,
        file: PathBuf::from("skill://thinkite").join(FILE),
        text: include_str!("thinkite.md")
            .replace("${PROGRAM}", &env::current_exe().map_or_else(|_| APP.to_owned(), |file: PathBuf| place(&file)))
            .replace("${CONFIG}", &place(&paths.config))
            .replace("${STATE}", &place(state)),
    }
}

/// Where to look, least important first.
pub fn folders(entries: &[Entry], paths: &Paths, here: &Path) -> Vec<PathBuf> {
    // Skills for other agents work here as well.
    let mut folders = vec![];
    for name in [".claude", ".agents"].into_iter().filter(|name| *name != ".claude" || paths.switches.claude_skills) {
        folders.push(paths.home.join(name).join("skills"));
        let levels = if paths.switches.project { usize::MAX } else { 0 };
        let mut above: Vec<_> = here.ancestors().take(levels).filter(|folder| *folder != paths.home).collect();
        above.reverse();
        folders.extend(above.into_iter().map(|folder| folder.join(name).join("skills")));
    }
    for entry in entries {
        if let Entry::Directory { path } = entry {
            folders.extend(["skill", "skills"].map(|name| path.join(name)));
        }
    }
    let named = entries.iter().filter_map(|entry| match entry {
        Entry::Document { info, .. } => info.skills.as_ref(),
        Entry::Directory { .. } => None,
    });
    for name in named.flatten().filter(|name| !name.starts_with("http://") && !name.starts_with("https://")) {
        folders.push(match name.strip_prefix("~/") {
            Some(rest) => paths.home.join(rest),
            None => here.join(name),
        });
    }
    folders
}

/// Folders with a `SKILL.md`, and Markdown files at the top. A skill has no other skills inside.
fn files(root: &Path) -> Vec<PathBuf> {
    let mut found = vec![];
    let mut folders = vec![(root.to_owned(), 0)];
    while let Some((folder, depth)) = folders.pop() {
        let main = folder.join(FILE);
        if main.is_file() {
            found.push(main);
            continue;
        }
        for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
            let (name, path) = (entry.file_name(), entry.path());
            let name = name.to_string_lossy();
            if name.starts_with('.') || IGNORED.contains(&&*name) {
                continue;
            }
            if path.is_dir() {
                if depth < MAX_DEPTH {
                    folders.push((path, depth + 1));
                }
            } else if depth == 0 && name.ends_with(".md") {
                found.push(path);
            }
        }
    }
    found.sort();
    found
}

fn read(folder: &Path, file: PathBuf) -> Option<Skill> {
    let content = fs::read_to_string(&file).ok().filter(|content| !content.is_empty())?;
    let Some((head, text)) = markdown::parse::<Head>(&content) else {
        tracing::debug!(file = %file.display(), "left out a skill whose settings do not fit");
        return None;
    };
    let alone = file.parent() == Some(folder) && file.file_name().is_some_and(|name| name != FILE);
    let named_after = if alone { file.file_stem() } else { file.parent().and_then(Path::file_name) };
    let id = named_after?.to_string_lossy().into_owned();
    let autoinvoke = head.metadata.as_ref().and_then(|metadata| yes_or_no(metadata.get("opencode/autoinvoke")?));
    let disabled = head.disable_model_invocation.as_ref().and_then(yes_or_no);
    Some(Skill {
        name: head.name.unwrap_or_else(|| id.clone()),
        id,
        description: head.description,
        autoinvoke: autoinvoke.or(disabled.filter(|disabled| *disabled).map(|_| false)),
        text: text.to_owned(),
        file,
    })
}

fn yes_or_no(value: &Value) -> Option<bool> {
    let text = value.as_str().map_or_else(|| value.to_string(), |text| text.trim().to_lowercase());
    match text.as_str() {
        "true" | "yes" | "on" | "1" => Some(true),
        "false" | "no" | "off" | "0" => Some(false),
        _ => None,
    }
}

impl Skill {
    /// Whether the model may find it by itself.
    pub fn is_offered(&self) -> bool {
        self.autoinvoke != Some(false)
    }

    /// The folder that relative paths in the skill refer to.
    pub fn folder(&self) -> String {
        self.file.parent().unwrap_or(Path::new("/")).to_string_lossy().into_owned()
    }

    /// The skill the way clients see it.
    pub fn shown(&self) -> Value {
        let mut shown = json!({
            "id": self.id,
            "name": self.name,
            "path": self.file.to_string_lossy(),
            "content": self.text,
        });
        if let Some(description) = &self.description {
            shown["description"] = description.as_str().into();
        }
        if let Some(autoinvoke) = self.autoinvoke {
            shown["autoinvoke"] = autoinvoke.into();
        }
        shown
    }

    /// What the model reads when the skill is loaded.
    pub fn content(&self) -> String {
        let files: String = self.files().iter().map(|file| format!("<file>{}</file>\n", file.display())).collect();
        format!(
            "<skill_content name=\"{name}\">\n# Skill: {name}\n\n{}\n\nBase directory for this skill: {}\nRelative \
             paths in this skill (e.g., scripts/, reference/) are relative to this base directory.\nNote: file list \
             is sampled.\n\n<skill_files>\n{files}</skill_files>\n</skill_content>",
            self.text.trim(),
            self.folder(),
            name = self.name,
        )
    }

    /// Some of the other files in the folder of the skill.
    fn files(&self) -> Vec<PathBuf> {
        let Some(folder) = self.file.parent().filter(|_| self.file.ends_with(FILE)) else { return vec![] };
        let ignored = Glob::new(&format!("{{{}}}", IGNORED.join(","))).map(|glob| glob.compile_matcher()).ok();
        let kept =
            move |entry: &ignore::DirEntry| !ignored.as_ref().is_some_and(|names| names.is_match(entry.file_name()));
        let walk = WalkBuilder::new(folder).standard_filters(false).filter_entry(kept).build();
        let files = walk.flatten().filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()));
        let mut files: Vec<_> = files.map(ignore::DirEntry::into_path).filter(|path| !path.ends_with(FILE)).collect();
        files.sort();
        files.truncate(MAX_FILES);
        files
    }
}

#[cfg(test)]
mod tests {
    use std::env;

    use super::*;

    #[test]
    fn what_we_tell_the_model_fits() {
        let blocks = |kind: &str| -> Vec<&str> {
            let parts = include_str!("thinkite.md").split(&format!("```{kind}\n")).skip(1).collect::<Vec<_>>();
            parts.into_iter().filter_map(|part| part.split("\n```").next()).collect()
        };
        for block in blocks("json") {
            let wanted: Value = serde_json::from_str(block).unwrap();
            let read = crate::config::settings::Settings::read(wanted.clone()).unwrap();
            assert_eq!(serde_json::to_value(&read).unwrap(), wanted);
            let document = Entry::Document { path: None, info: Box::new(read) };
            let servers = wanted.pointer("/mcp/servers").and_then(Value::as_object).map_or(0, |all| all.len());
            assert_eq!(crate::mcp::config::servers(&[document]).len(), servers);
        }
        let folder = env::temp_dir().join(crate::id::ascending("thinkite-agents"));
        fs::create_dir_all(folder.join("agents")).unwrap();
        fs::write(folder.join("agents/reviewer.md"), blocks("markdown")[2]).unwrap();
        let agents = crate::agent::file::all(&folder);
        assert_eq!(agents[0].1.permissions.as_ref().unwrap().len(), 1);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn skills_in_a_folder() {
        let root = std::env::temp_dir().join(crate::id::ascending("thinkite-skills"));
        for (file, text) in [
            ("single.md", "Text"),
            ("deep/er/SKILL.md", "---\nname: Deeper\ndisable-model-invocation: yes\n---\n\nDig.\n"),
            ("deep/er/docs/a.txt", "a"),
            ("deep/er/docs/SKILL.md", "not one of its own"),
            ("deep/note.md", "not a skill"),
        ] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let found: Vec<_> = files(&root).into_iter().filter_map(|file| read(&root, file)).collect();
        let short: Vec<_> =
            found.iter().map(|skill| (skill.id.as_str(), skill.name.as_str(), skill.is_offered())).collect();
        assert_eq!(short, [("er", "Deeper", false), ("single", "single", true)]);
        let content = found[0].content();
        assert!(content.contains("# Skill: Deeper\n\nDig.\n\nBase") && content.contains("docs/a.txt</file>"));
        fs::remove_dir_all(root).unwrap();
    }
}
