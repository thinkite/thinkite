//! Texts that follow a command, as after `<<EOF`.

use super::unit::{HEREDOC, ansi_quote};
use super::{Evaluation, Found, Opaque, Scanner, State, Text, at};

pub(super) struct Heredoc {
    delimiter: String,
    /// The delimiter as Dash reads it, if that is another one.
    delimiter_of_dash: Option<String>,
    /// Nothing in the text is expanded.
    quoted: bool,
    /// Tabs at the start of a line do not count.
    tabs: bool,
    pub binds: Option<bool>,
    /// Its command is over.
    pub owned: bool,
    /// The command that gets the text, and where that starts.
    pub command: Option<(usize, usize)>,
}

impl Scanner {
    /// Reads the texts that start after the line break at `index`, and returns where to go on.
    pub(super) fn read_heredocs(&mut self, state: &mut State, index: usize, depth: usize) -> Found<usize> {
        let input = state.input;
        let mut end = index;
        for heredoc in std::mem::take(&mut state.heredocs) {
            let (body, after) = heredoc.body(input, end + 1).ok_or(Opaque::Heredoc)?;
            if let Some((command, start)) = heredoc.command {
                self.commands[command].text = input[start..after].trim_matches(super::is_space).to_owned();
            }
            let mut text = Text::default();
            match heredoc.quoted {
                true => text.push(body),
                false => _ = self.span(body, 0, depth, &mut state.commands, &HEREDOC, true, Some(&mut text))?,
            }
            if heredoc.binds == Some(true) {
                self.evaluates(&text, Evaluation::Deferred);
            }
            end = after;
        }
        Ok(end + 1)
    }

    /// Reads the word after `<<`, and returns where it ends.
    pub(super) fn delimiter(&self, input: &str, start: usize, tabs: bool) -> Option<(Heredoc, usize)> {
        let (mut delimiter, mut of_dash) = (String::new(), None::<String>);
        let (mut quoted, mut started, mut quote, mut end) = (false, false, None, start);
        let mut index = start;
        while let Some(c) = at(input, index) {
            let rest = &input[index..];
            let next = at(input, index + c.len_utf8());
            match (quote, c) {
                _ if !started && matches!(c, ' ' | '\t') => {
                    index += 1;
                    continue;
                }
                _ if !started && c == '#' => return None,
                (None, ' ' | '\t' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>') => break,
                (None, '$') if rest.starts_with("$\\\n") || rest.starts_with("$\"") => return None,
                (None, '$') if next == Some('\'') => {
                    let (value, close) = ansi_quote(input, index + 1, self.dialect, false).ok()?;
                    if input[index + 2..].find('\'') != Some(close - index - 2) {
                        return None;
                    }
                    // Dash keeps the `$`.
                    let of_dash = of_dash.get_or_insert_with(|| delimiter.clone());
                    of_dash.push('$');
                    of_dash.push_str(&input[index + 2..close]);
                    delimiter.push_str(&value);
                    (quoted, started) = (true, true);
                    index = close + 1;
                    end = index;
                    continue;
                }
                (Some(open), c) if open == c => {
                    quote = None;
                    index += 1;
                    end = index;
                    continue;
                }
                (None | Some('"'), '\\') => {
                    let next = next?;
                    if next == '\n' {
                        index += 2;
                        continue;
                    }
                    if quote.is_none() || matches!(next, '$' | '`' | '"' | '\\') {
                        (quoted, started) = (true, true);
                        if let Some(of_dash) = &mut of_dash {
                            of_dash.push(next);
                        }
                        delimiter.push(next);
                        index += 1 + next.len_utf8();
                        end = index;
                        continue;
                    }
                }
                (None, '\'' | '"') => {
                    quote = Some(c);
                    (quoted, started) = (true, true);
                    index += 1;
                    end = index;
                    continue;
                }
                _ => {}
            }
            if let Some(of_dash) = &mut of_dash {
                of_dash.push(c);
            }
            delimiter.push(c);
            started = true;
            index += c.len_utf8();
            end = index;
        }
        let heredoc =
            Heredoc { delimiter, delimiter_of_dash: of_dash, quoted, tabs, binds: None, owned: false, command: None };
        (started && quote.is_none()).then_some((heredoc, end))
    }
}

impl Heredoc {
    /// The text from `start` on, and where the line of the delimiter ends.
    fn body<'a>(&self, input: &'a str, start: usize) -> Option<(&'a str, usize)> {
        let (mut line_start, mut piece_start) = (start, start);
        let mut line = String::new();
        // How many backslashes the line ends with. An odd number joins it with the next one.
        let mut backslashes = 0;
        while piece_start <= input.len() {
            let end = input[piece_start..].find('\n').map_or(input.len(), |length| piece_start + length);
            let mut piece = &input[piece_start..end];
            if self.tabs && piece_start == line_start {
                piece = piece.trim_start_matches('\t');
            }
            let run = piece.len() - piece.trim_end_matches('\\').len();
            backslashes = if run == piece.len() { backslashes + run } else { run };
            if !self.quoted && backslashes % 2 == 1 && end < input.len() {
                line.push_str(&piece[..piece.len().saturating_sub(1)]);
                backslashes -= 1;
                piece_start = end + 1;
                continue;
            }
            line.push_str(piece);
            if self.delimiter_of_dash.as_ref() == Some(&line) {
                return None;
            }
            if line == self.delimiter {
                // Dash does not join the lines of a delimiter, so another one below would be the real one.
                let rest = input.get(end + 1..).unwrap_or_default();
                let joined = piece_start > line_start;
                return (!joined || !rest.contains(&self.delimiter)).then_some((&input[start..line_start], end));
            }
            line.clear();
            backslashes = 0;
            piece_start = end + 1;
            line_start = piece_start;
        }
        None
    }
}
