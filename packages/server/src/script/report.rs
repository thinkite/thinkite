//! What the model is told when a script is over.

use psychoscript::{Data, Diagnostic, DiagnosticKind, Outcome};
use serde_json::Value;

use super::book::{Row, Status, head};

/// How many earlier calls are listed.
const LISTED: usize = 10;

pub fn report(outcome: &Outcome, rows: &[Row]) -> String {
    let list = |title: &str, lines: Vec<String>| (!lines.is_empty()).then(|| format!("{title}:\n{}", lines.join("\n")));
    let warning = |one: &Diagnostic| format!("- [{}] {}", one.kind.name(), one.message_lossy());
    let warnings = outcome.result.is_ok().then(|| list("Warnings", outcome.warnings.iter().map(warning).collect()));
    let logs = list("Logs", outcome.log_lines());
    let (warnings, has_logs) = (warnings.flatten(), logs.is_some());
    let main = match &outcome.result {
        // A script that only prints has no result worth a word.
        Ok(value) if value.is_null() && (warnings.is_some() || has_logs) => None,
        Ok(value) => Some(written(value)),
        Err(problem) => Some(failure(problem, rows)),
    };
    let parts = [main, warnings, logs].into_iter().flatten().filter(|part| !part.is_empty());
    parts.collect::<Vec<_>>().join("\n\n")
}

fn written(value: &Data) -> String {
    match value.as_string() {
        Some(text) => text.to_string_lossy().into_owned(),
        None => value.to_json_string(),
    }
}

fn failure(problem: &Diagnostic, rows: &[Row]) -> String {
    let message = problem.message_lossy();
    let mut lines = vec![message.clone()];
    lines.extend(problem.suggestions_lossy().into_iter().filter(|hint| !message.contains(hint)));
    let mut failed = rows.iter().filter(|row| row.status == Status::Error);
    // Of several calls, the one that stopped the script. A single call needs no pointing out.
    if problem.kind == DiagnosticKind::Host("ToolFailure".into())
        && let (Some(row), None, true) = (failed.next(), failed.next(), rows.len() > 1)
    {
        lines.extend([String::new(), format!("Failed call: {}", call(row, 300))]);
    }
    let ran: Vec<_> = rows.iter().filter(|row| matches!(row.status, Status::Completed | Status::Interrupted)).collect();
    if !ran.is_empty() {
        let title = "Tool calls that already ran; a failed script doesn't undo them:";
        lines.extend([String::new(), title.to_owned()]);
        let earlier = ran.len().saturating_sub(LISTED);
        if earlier > 0 {
            lines.push(format!("- … {earlier} earlier calls"));
        }
        lines.extend(ran[earlier..].iter().map(|row| {
            let was_cut = row.status == Status::Interrupted;
            let note = if was_cut { " (interrupted; it may have partly run)" } else { "" };
            format!("- {}{note}", call(row, 150))
        }));
    }
    lines.join("\n").trim().to_owned()
}

fn call(row: &Row, limit: usize) -> String {
    let input = row.input.as_ref().map_or_else(|| "{}".to_owned(), Value::to_string);
    match head(&input, limit) {
        Some(start) => format!("{}({start}…)", row.tool),
        None => format!("{}({input})", row.tool),
    }
}
