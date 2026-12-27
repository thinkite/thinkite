//! What the environment decides about the settings. The names are those of opencode.

use std::env;
use std::path::PathBuf;

use crate::config::Entry;

#[derive(Debug, Clone)]
pub struct Switches {
    /// Settings, agents, commands and skills of the project count.
    pub project: bool,
    /// Skills in `.claude` count.
    pub claude_skills: bool,
    /// `CLAUDE.md` counts where there is no `AGENTS.md`.
    pub claude_prompt: bool,
    /// One more settings file.
    pub file: Option<PathBuf>,
    /// Settings that are given directly.
    pub content: Option<String>,
    /// Flags to turn on, or off with `-` in front.
    flags: String,
}

impl Switches {
    /// `variable` reads one, given its name without the name of the program.
    pub fn read(variable: impl Fn(&str) -> Option<String>) -> Self {
        let is_on = |name: &str| variable(name).is_some_and(|value| ["1", "true"].contains(&&*value.to_lowercase()));
        let no_claude = is_on("DISABLE_CLAUDE_CODE");
        let project = ["CONFIG_PROJECT_DISABLE", "DISABLE_PROJECT_CONFIG"];
        let project = project.into_iter().find(|name| variable(name).is_some());
        Self {
            project: !project.is_some_and(is_on),
            claude_skills: !no_claude && !is_on("DISABLE_CLAUDE_CODE_SKILLS"),
            claude_prompt: !no_claude && !is_on("DISABLE_CLAUDE_CODE_PROMPT"),
            file: variable("CONFIG").map(|file| env::current_dir().unwrap_or_default().join(file)),
            content: variable("CONFIG_CONTENT"),
            flags: variable("FLAGS").unwrap_or_default(),
        }
    }

    /// Whether something that opencode is still trying out is wanted.
    pub fn is_wanted(&self, flag: &str, entries: &[Entry]) -> bool {
        let named = |wanted: &str| {
            let flags = self.flags.split(',').map(str::trim);
            flags.rev().find_map(|flag| match flag.strip_prefix('-') {
                Some(flag) => (flag == wanted).then_some(false),
                None => (flag == wanted).then_some(true),
            })
        };
        let settings = || {
            entries.iter().rev().filter_map(|entry| match entry {
                Entry::Document { info, .. } => info.experimental.as_ref(),
                Entry::Directory { .. } => None,
            })
        };
        named(flag)
            .or_else(|| named("all").filter(|all| *all))
            .or_else(|| settings().next()?.get(flag)?.as_bool())
            .unwrap_or_else(|| {
                settings().find_map(|settings| settings.get("all_flags")).is_some_and(|all| *all == true)
            })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::config::settings::Settings;

    fn switches(variables: &[(&str, &str)]) -> Switches {
        Switches::read(|name| variables.iter().find(|(key, _)| *key == name).map(|(_, value)| (*value).to_owned()))
    }

    #[test]
    fn reads_the_environment() {
        let usual = switches(&[]);
        assert!(usual.project && usual.claude_skills && usual.claude_prompt && usual.file.is_none());
        assert!(!switches(&[("DISABLE_PROJECT_CONFIG", "TRUE")]).project);
        assert!(switches(&[("DISABLE_PROJECT_CONFIG", "1"), ("CONFIG_PROJECT_DISABLE", "0")]).project);
        let no_claude = switches(&[("DISABLE_CLAUDE_CODE", "1")]);
        assert!(!no_claude.claude_skills && !no_claude.claude_prompt);
    }

    #[test]
    fn flags() {
        let entry = |experimental| {
            let info = Settings::read(json!({"experimental": experimental})).unwrap();
            Entry::Document { path: None, info: Box::new(info) }
        };
        let is_on = |flags: &str, entries: &[Entry]| switches(&[("FLAGS", flags)]).is_wanted("a", entries);
        assert!(!is_on("", &[]) && is_on("b, a", &[]) && is_on("all", &[]) && !is_on("all,-a", &[]));
        assert!(is_on("", &[entry(json!({"a": true}))]) && !is_on("-a", &[entry(json!({"a": true}))]));
        // Only the last document that has any of these settings counts, but `all_flags` holds everywhere.
        assert!(!is_on("", &[entry(json!({"a": true})), entry(json!({"b": true}))]));
        assert!(is_on("", &[entry(json!({"all_flags": true})), entry(json!({"b": true}))]));
    }
}
