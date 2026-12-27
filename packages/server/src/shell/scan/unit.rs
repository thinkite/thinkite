//! Quotes and expansions inside of words.

use super::{
    Close, Dialect, Evaluation, Found, LazyLock, MAX_DEPTH, Opaque, Regex, Scanner, Text, at, operator, pattern,
    skip_joins,
};

/// How a text is read.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Mode {
    Word,
    /// As in double quotes.
    Quoted,
    /// As in double quotes, where a backslash still protects any character.
    Arithmetic,
}

/// A text up to a closing character.
pub(super) struct Span {
    open: Option<char>,
    close: Option<char>,
    /// Characters that shells read in different ways here.
    reject: &'static str,
    mode: Mode,
}

const fn span(open: Option<char>, close: char, reject: &'static str, mode: Mode) -> Span {
    Span { open, close: Some(close), reject, mode }
}

const DOUBLE: Span = span(None, '"', "", Mode::Quoted);
pub(super) const HEREDOC: Span = Span { open: None, close: None, reject: "", mode: Mode::Quoted };
/// Bash reads `((…))` that is no arithmetic, for example with a comment, as two blocks.
pub(super) const ARITHMETIC: Span = span(Some('('), ')', ";#}", Mode::Arithmetic);
pub(super) const ARITHMETIC_OF_FOR: Span = span(Some('('), ')', "#}", Mode::Arithmetic);
const ARITHMETIC_IN_BRACKETS: Span = span(None, ']', ";|&<>()[\n'\"\\#", Mode::Arithmetic);
pub(super) const SUBSCRIPT: Span = span(Some('['), ']', "\"}", Mode::Arithmetic);
const QUOTED_SUBSCRIPT: Span = span(Some('['), ']', "\"", Mode::Quoted);
/// Dash splits it at spaces and operators.
pub(super) const SUBSCRIPT_OF_ASSIGNMENT: Span = span(Some('['), ']', " \t\n\r\x0b\x0c;&|<>()", Mode::Arithmetic);
/// Some shells read these quotes as quotes and others as text, so nothing may stand in them that would differ.
const QUOTE_IN_ARITHMETIC: Span = span(None, '\'', "()[];\"}", Mode::Quoted);
const DOUBLE_IN_ARITHMETIC: Span = span(None, '"', "()[];}", Mode::Quoted);
const QUOTE_IN_PARAMETER: Span = span(None, '\'', "\"}[]", Mode::Quoted);

const EXPANSIONS: &[&str] = &["$$", "$((", "$(", "${", "$[", "$'", "$\""];

pattern!(NO_FORK, r"^\$\{(?:\\\n)*[ \t\n|]");
pattern!(ZSH_GLOB, r"^(?:[\^=~#+]|\\\n)*~");
pattern!(ZSH_SUBSCRIPT, r"^\$(?:[\^=+~#]|\\\n)*(?:[A-Za-z_](?:[A-Za-z0-9_]|\\\n)*|[@*#?$!0-9-])(?:\\\n)*\[");
pattern!(PARAMETER_PREFIX, r"^(?:\\\n)*(?:\([^)]*\))?(?:[!#^=+~]|\\\n)*");
pattern!(PARAMETER_NAME, r"^(?:[A-Za-z_](?:[A-Za-z0-9_]|\\\n)*|[0-9](?:[0-9]|\\\n)*|[@*#?$!-])(?:\\\n)*");
pattern!(PARAMETER_PROMPT, r"^@(?:\\\n)*[EP](?:\\\n)*\}");
pattern!(ZSH_TABLE_NAME, r"^(?:(?:dis_)?(?:functions|[gs]?aliases)|options|commands)$");
pattern!(READ_BY_DASH_IN_ANOTHER_WAY, r#"[#"\n]|\\'"#);

impl Scanner {
    /// Reads one quote or expansion at `index`, and returns where it ends; nothing if this is ordinary text.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn unit(
        &mut self,
        input: &str,
        index: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        mode: Mode,
        bracket: bool,
        mut text: Option<&mut Text>,
    ) -> Found<Option<usize>> {
        let c = at(input, index).unwrap_or_default();
        let next = at(input, index + c.len_utf8()).unwrap_or('\0');
        let mut push = |piece: &str| _ = text.as_mut().map(|text| text.push(piece));
        if c == '\\' {
            if mode == Mode::Quoted && !matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                return Ok(None);
            }
            let end = (index + 1 + next.len_utf8()).min(input.len());
            if next != '\n' {
                push(&input[index + 1..end]);
            }
            return Ok(Some(end));
        }
        if c == '$' && !self.is_bash() {
            if evaluates_in_zsh(input, index) {
                return Err(Opaque::Dynamic);
            }
            if mode != Mode::Arithmetic
                && let Some(head) = ZSH_SUBSCRIPT.find(&input[index..])
            {
                let mut inside = Text::default();
                let span = if mode == Mode::Quoted { &QUOTED_SUBSCRIPT } else { &SUBSCRIPT };
                let end = self.subscript(input, index + head.len(), depth, commands, span, &mut inside)?;
                if let Some(text) = text {
                    text.word.push_str(&format!("{}{}]", head.as_str(), inside.word));
                }
                return Ok(Some(end));
            }
        }
        let opener = match c {
            '$' => operator(input, index, EXPANSIONS)?,
            '<' if mode == Mode::Word => operator(input, index, &["<("])?,
            '>' if mode == Mode::Word => operator(input, index, &[">("])?,
            _ => None,
        };
        let quote_from =
            |start: usize| input.get(start..).and_then(|rest| rest.find('\'')).map(|length| start + length);
        match (mode, c, opener) {
            (_, _, Some("$$")) => {
                let quote = skip_joins(input, index + 2);
                if at(input, quote) == Some('\'') {
                    let close = quote_from(quote + 1).ok_or(Opaque::Quote)?;
                    // Only some shells read `$$'…'` with escapes.
                    if input[quote + 1..close].contains('\\') && quote_from(close + 1).is_some() {
                        return Err(Opaque::Quote);
                    }
                }
                if let Some(text) = text {
                    text.word.push_str("$$");
                }
                return Ok(Some(index + 2));
            }
            (Mode::Word, _, Some("$'")) => {
                let (value, close) = ansi_quote(input, index + 1, self.dialect, true)?;
                let first = quote_from(index + 2).unwrap_or(close);
                // Dash does not know `$'…'`, and ends it at the first quote.
                let ends_early = close != first
                    && (!self.is_bash() && index >= 2 && input.as_bytes()[index - 2] == b'$'
                        || self.dialect == Dialect::Posix
                            && (quote_from(first + 1).is_some_and(|second| second < close)
                                || READ_BY_DASH_IN_ANOTHER_WAY.is_match(&input[first + 1..])));
                if ends_early {
                    return Err(Opaque::Quote);
                }
                push(&value);
                return Ok(Some(close + 1));
            }
            (Mode::Arithmetic, _, Some("$'")) => {
                let same = |(value, close): &(String, usize)| {
                    Some(*close) == quote_from(index + 2) && !value.contains(['(', ')', '[', ']', ';', '"', '}'])
                };
                let quote = ansi_quote(input, index + 1, self.dialect, true).ok().filter(same);
                push(&quote.ok_or(Opaque::Structure)?.0);
                return self.span(input, index + 2, depth, commands, &QUOTE_IN_ARITHMETIC, bracket, text).map(Some);
            }
            (Mode::Word, '\'', _) => {
                let close = quote_from(index + 1).ok_or(Opaque::Quote)?;
                push(&input[index + 1..close]);
                return Ok(Some(close + 1));
            }
            (Mode::Arithmetic, '\'', _) => {
                return self.span(input, index + 1, depth, commands, &QUOTE_IN_ARITHMETIC, bracket, text).map(Some);
            }
            (Mode::Word, _, Some("$\"")) => {
                return self.span(input, index + 2, depth, commands, &DOUBLE, bracket, text).map(Some);
            }
            (Mode::Word | Mode::Arithmetic, '"', _) => {
                let span = if mode == Mode::Word { &DOUBLE } else { &DOUBLE_IN_ARITHMETIC };
                return self.span(input, index + 1, depth, commands, span, bracket, text).map(Some);
            }
            _ => {}
        }
        let end = match opener {
            Some("<(" | ">(") => self.nested(input, index + 2, depth, commands, Close::Parenthesis, None)?,
            Some("$'" | "$\"") | None if c != '`' => {
                let is_parameter = next.is_ascii_alphanumeric() || "_@*#?$!-".contains(next);
                if c != '$' || !is_parameter {
                    return Ok(None);
                }
                if let Some(text) = text {
                    text.word.push('$');
                }
                return Ok(Some(index + 1));
            }
            _ => self.expansion(input, index, depth, commands, mode != Mode::Word, bracket, text.as_deref_mut())?,
        };
        if let Some(text) = text {
            text.word.push_str(&input[index..end]);
        }
        Ok(Some(end))
    }

    /// Reads a subscript after its `[`. For most arrays that is arithmetic.
    pub(super) fn subscript(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        span: &Span,
        text: &mut Text,
    ) -> Found<usize> {
        if self.subscripts >= MAX_DEPTH {
            return Err(Opaque::Structure);
        }
        self.subscripts += 1;
        let end = self.span(input, start, depth, commands, span, false, Some(text));
        self.subscripts -= 1;
        let end = end?;
        self.sink_bracket = true;
        match self.evaluates(text, Evaluation::Arithmetic) {
            true => Err(Opaque::Dynamic),
            false => Ok(end),
        }
    }

    /// Reads up to the closing character of `span`, and returns what comes after it.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn span(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        span: &Span,
        bracket: bool,
        mut text: Option<&mut Text>,
    ) -> Found<usize> {
        let mut nesting = 0;
        let mut index = start;
        while let Some(c) = at(input, index) {
            self.spend()?;
            let (opens, closes) = (span.open == Some(c), span.close == Some(c));
            if closes && nesting == 0 {
                return Ok(index + c.len_utf8());
            }
            // After a digit, `#` ends the base of a number. After `$` it is a parameter.
            let is_part = c == '#' && input[..index].ends_with(|before: char| before.is_ascii_digit() || before == '$');
            if span.reject.contains(c) && !is_part {
                return Err(Opaque::Structure);
            }
            if opens {
                nesting += 1;
                if nesting + depth > MAX_DEPTH {
                    return Err(Opaque::Structure);
                }
            }
            if closes {
                nesting -= 1;
            }
            if !opens
                && !closes
                && let Some(end) = self.unit(input, index, depth, commands, span.mode, bracket, text.as_deref_mut())?
            {
                index = end;
                continue;
            }
            let mut end = index + c.len_utf8();
            if c == '\\'
                && let Some(next) = at(input, end)
                && (span.open == Some(next) || span.close == Some(next))
            {
                end += next.len_utf8();
            }
            if let Some(text) = &mut text {
                text.push(&input[index..end]);
            }
            index = end;
        }
        if span.close.is_some() { Err(Opaque::Quote) } else { Ok(input.len()) }
    }

    /// Reads the commands of a substitution, and returns what comes after its closing character.
    pub(super) fn nested(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        close: Close,
        text: Option<&mut Text>,
    ) -> Found<usize> {
        let list = self.list(input, start, depth + 1, close, None, text)?;
        commands.extend(list.commands);
        Ok(list.end + 1)
    }

    /// Reads what starts with `$(`, `${`, `$[` or a backtick.
    #[allow(clippy::too_many_arguments)]
    fn expansion(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        quoted: bool,
        bracket: bool,
        text: Option<&mut Text>,
    ) -> Found<usize> {
        if depth >= MAX_DEPTH {
            return Err(Opaque::Substitution);
        }
        let rest = &input[start..];
        if rest.starts_with('`') {
            return self.backticks(input, start, depth + 1, commands, quoted, text);
        }
        if rest.starts_with("$((")
            && let Some(end) = self.arithmetic(input, start + 3, depth + 1, commands, &ARITHMETIC)?
        {
            return Ok(end);
        }
        if rest.starts_with("$(") {
            return self.nested(input, start + 2, depth, commands, Close::Parenthesis, text);
        }
        if let Some(open) = NO_FORK.find(rest) {
            return self.nested(input, start + open.len(), depth, commands, Close::NoFork, text);
        }
        if rest.starts_with("${") {
            let mut inside = Text::default();
            let end = self.parameter(input, start + 2, depth + 1, commands, quoted, &mut inside)?;
            // These read the variable that is named in another one, with its subscript.
            let indirect = at(input, skip_joins(input, start + 2)) == Some('!')
                || !self.is_bash() && zsh_flags(rest).is_some_and(|(_, names)| names);
            if indirect {
                self.sink_variable = true;
                if self.evaluates(&inside, Evaluation::Binding) {
                    return Err(Opaque::Dynamic);
                }
            }
            if let Some(text) = text {
                text.literal.push_str(&inside.literal);
                text.output.push_str(&inside.output);
            }
            return Ok(end);
        }
        // Dash knows no `$[`, and splits the words in it.
        if !bracket && self.dialect == Dialect::Posix {
            return Err(Opaque::Substitution);
        }
        let mut inside = Text::default();
        let span = &ARITHMETIC_IN_BRACKETS;
        let end = self.span(input, start + 2, depth + 1, commands, span, true, Some(&mut inside))?;
        match self.evaluates(&inside, Evaluation::Arithmetic) {
            true => Err(Opaque::Dynamic),
            false => Ok(end),
        }
    }

    /// Reads arithmetic after its `((`; nothing if it ends with a single `)`, which makes it a block in another one.
    pub(super) fn arithmetic(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        span: &Span,
    ) -> Found<Option<usize>> {
        let (mut inside, mut text) = (vec![], Text::default());
        let end =
            self.span(input, start, depth, &mut inside, span, true, Some(&mut text)).map_err(|_| Opaque::Structure)?;
        if operator(input, end - 1, &["))"])?.is_none() {
            return Ok(None);
        }
        if self.evaluates(&text, Evaluation::Arithmetic) {
            return Err(Opaque::Dynamic);
        }
        commands.extend(inside);
        Ok(Some(end + 1))
    }

    fn backticks(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        quoted: bool,
        text: Option<&mut Text>,
    ) -> Found<usize> {
        let mut source = String::new();
        let mut index = start + 1;
        while let Some(c) = at(input, index) {
            self.spend()?;
            if c == '`' {
                let list = self.list(&source, 0, depth, Close::End, None, text).map_err(|_| Opaque::Substitution)?;
                commands.extend(list.commands);
                return Ok(index + 1);
            }
            index += c.len_utf8();
            let next = at(input, index);
            let escapes = matches!(next, Some('$' | '`' | '\\' | '\n')) || quoted && next == Some('"');
            if c == '\\'
                && escapes
                && let Some(next) = next
            {
                index += 1;
                if next != '\n' {
                    source.push(next);
                }
                continue;
            }
            source.push(c);
        }
        Err(Opaque::Substitution)
    }

    /// Reads `${…}` after its start.
    fn parameter(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        quoted: bool,
        text: &mut Text,
    ) -> Found<usize> {
        let name_start = start + PARAMETER_PREFIX.find(&input[start..]).map_or(0, |prefix| prefix.len());
        // Where the operator after the name is.
        let mut after_name = PARAMETER_NAME.find(&input[name_start..]).map(|name| name_start + name.len());
        let name = after_name.map(|end| input[name_start..end].replace("\\\n", "")).unwrap_or_default();
        if !self.is_bash() {
            let sets = || after_name.and_then(|end| at(input, end)).is_none_or(|c| matches!(c, '[' | '=' | ':'));
            if matches!(&*name, "NULLCMD" | "READNULLCMD") || ZSH_TABLE_NAME.is_match(&name) && sets() {
                return Err(Opaque::Dynamic);
            }
        }
        self.sink_eval |= name == "PS4";
        // How the words after the operator are evaluated, and where they start in `text`.
        let mut evaluated = None;
        let mut index = start;
        while let Some(c) = at(input, index) {
            self.spend()?;
            let rest = &input[index..];
            if c == '}' {
                if let Some((evaluation, word, literal)) = evaluated {
                    let words = Text {
                        word: text.word[word..].to_owned(),
                        literal: text.literal[literal..].to_owned(),
                        output: text.output.clone(),
                    };
                    if self.evaluates(&words, evaluation) {
                        return Err(Opaque::Dynamic);
                    }
                }
                return Ok(index + 1);
            }
            if after_name == Some(index) && evaluated.is_none() {
                let evaluation = match c {
                    '=' => Some(Evaluation::Deferred),
                    ':' => match at(input, index + 1) {
                        Some('=') => Some(Evaluation::Deferred),
                        Some('-' | '?' | '+') | None => None,
                        Some(_) => Some(Evaluation::Arithmetic),
                    },
                    _ => None,
                };
                evaluated = evaluation.map(|evaluation| (evaluation, text.word.len(), text.literal.len()));
            }
            // Bash evaluates the value of `${name@P}`.
            if PARAMETER_PROMPT.is_match(rest) {
                return Err(Opaque::Dynamic);
            }
            // Zsh takes the words for file patterns, and these can have code in parentheses.
            if !quoted && !self.is_bash() && c == '(' && index > start {
                return Err(Opaque::Dynamic);
            }
            if quoted && c == '\'' && input[..index].ends_with('$') {
                text.literal.push_str(&ansi_quote(input, index, self.dialect, true)?.0);
            }
            let is_subscript = after_name == Some(index) && c == '[';
            let end = match c {
                _ if is_subscript => {
                    Some(self.subscript(input, index + 1, depth, commands, &SUBSCRIPT, &mut Text::default())?)
                }
                '\'' if quoted => {
                    Some(self.span(input, index + 1, depth, commands, &QUOTE_IN_PARAMETER, false, Some(text))?)
                }
                '"' if quoted => Some(self.span(input, index + 1, depth, commands, &DOUBLE, false, Some(text))?),
                _ => {
                    let mode = if quoted { Mode::Quoted } else { Mode::Word };
                    self.unit(input, index, depth, commands, mode, false, Some(text))?
                }
            };
            let Some(end) = end else {
                text.push(&rest[..c.len_utf8()]);
                index += c.len_utf8();
                continue;
            };
            // An old Bash ends the parameter at a `}` in here.
            if quoted && rest.starts_with("$(") && input[index..end].contains('}') {
                return Err(Opaque::Substitution);
            }
            if is_subscript || index == name_start && rest.starts_with("${") {
                after_name = Some(skip_joins(input, end));
            }
            index = end;
        }
        Err(Opaque::Substitution)
    }
}

/// Zsh can evaluate a value with flags as in `${(e)name}`, and take it for a file pattern with `~`, which can run code.
fn evaluates_in_zsh(input: &str, index: usize) -> bool {
    let mut rest = &input[index + 1..];
    if rest.starts_with("{\\\n") {
        return true;
    }
    if rest.starts_with("{(") {
        let Some((length, _)) = zsh_flags(&input[index..]) else { return true };
        rest = &input[index + length..];
    }
    ZSH_GLOB.is_match(rest.strip_prefix('{').unwrap_or(rest))
}

/// How long the start of `${(flags)name}` is, and whether the value names another variable. Nothing if one of the
/// flags may evaluate something.
fn zsh_flags(input: &str) -> Option<(usize, bool)> {
    let mut rest = input.strip_prefix("${(")?;
    let mut names = false;
    loop {
        let c = rest.chars().next()?;
        rest = &rest[c.len_utf8()..];
        match c {
            ')' => return Some((input.len() - rest.len(), names)),
            'q' => rest = rest.strip_prefix('+').unwrap_or(rest),
            // These take a text between two of the same characters.
            'j' | 's' => {
                let mark = rest.chars().next().filter(|mark| !"({[<\\".contains(*mark))?;
                let (text, after) = rest[mark.len_utf8()..].split_once(mark)?;
                if text.contains(')') {
                    return None;
                }
                rest = after;
            }
            c if "@AaBbCcDEfFikLMmNnOoPpStUuVvWwXZz0-".contains(c) => names |= c == 'P',
            _ => return None,
        }
    }
}

/// Reads `'…'` with the escapes of `$'…'`, and returns the text and where the closing quote is.
pub(super) fn ansi_quote(input: &str, start: usize, dialect: Dialect, unicode: bool) -> Found<(String, usize)> {
    let mut value = String::new();
    let mut index = start + 1;
    while let Some(c) = at(input, index) {
        index += c.len_utf8();
        if c == '\'' {
            return Ok((value, index - 1));
        }
        if c != '\\' {
            value.push(c);
            continue;
        }
        let Some(escaped) = at(input, index) else { break };
        index += escaped.len_utf8();
        let simple = match escaped {
            'a' => Some('\x07'),
            'b' => Some('\x08'),
            'e' | 'E' => Some('\x1b'),
            'f' => Some('\x0c'),
            'n' => Some('\n'),
            'r' => Some('\r'),
            't' => Some('\t'),
            'v' => Some('\x0b'),
            '\\' | '\'' | '"' | '?' => Some(escaped),
            _ => None,
        };
        if let Some(simple) = simple {
            value.push(simple);
            continue;
        }
        let (from, most, base) = match escaped {
            'x' => (index, 2, 16),
            'u' if unicode => (index, 4, 16),
            'U' if unicode => (index, 8, 16),
            '0'..='7' => (index - 1, 3, 8),
            _ => (index, 0, 16),
        };
        let length = input[from..].chars().take(most).take_while(|digit| digit.is_digit(base)).count();
        if length > 0 {
            let point = u32::from_str_radix(&input[from..from + length], base).ok();
            let point = point.filter(|point| *point != 0).and_then(char::from_u32);
            value.push(point.ok_or(Opaque::UnknownEscape)?);
            index = from + length;
            continue;
        }
        // Shells disagree about what other escapes mean.
        let unclear = match dialect {
            Dialect::Posix => true,
            Dialect::Bash => escaped == 'c' || !unicode && matches!(escaped, 'u' | 'U'),
            Dialect::Zsh => matches!(escaped, 'C' | 'M' | 'x' | 'u' | 'U'),
        };
        if unclear {
            return Err(Opaque::UnknownEscape);
        }
        if dialect == Dialect::Bash {
            value.push('\\');
        }
        value.push(escaped);
    }
    Err(Opaque::Quote)
}
