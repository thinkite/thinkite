//! The first part of the system prompt. It is the same for every model.

use crate::tool::Definition;

const USUAL: &str = include_str!("../agent/prompt/system.txt");

/// The start of the system prompt, with advice for the tools that are there.
pub fn base(tools: &[Definition]) -> String {
    const SHELL: &str = "- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do \
        what you need.\n- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the \
        output becomes noisy in a way that makes the user's side of the conversation worse.";
    const WRITE: &str = "- Use the write tool to create files or completely replace their content. Prefer using the \
        edit tool for targeted changes.";
    const EDIT: &str = "- Use the edit tool for targeted changes to existing text files. It replaces the exact text \
        in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly \
        once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to \
        true to replace every occurrence.";
    let advice = [("shell", SHELL), ("write", WRITE), ("edit", EDIT)];
    let useful = advice.iter().filter(|(name, _)| tools.iter().any(|tool| tool.name == *name));
    let useful: Vec<_> = useful.map(|(_, advice)| *advice).collect();
    USUAL.replacen("${OPENCODE_TOOL_GUIDANCE}", &useful.join("\n"), 1).trim_end().to_owned()
}
