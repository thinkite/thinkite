//! Reads shell script the way the shell would, and says no where shells disagree or where text turns into code only
//! when it runs. The rules are those of opencode, so that both ask for the same commands.

mod compound;
mod heredoc;
mod unit;

use std::sync::LazyLock;

use regex::Regex;

use heredoc::Heredoc;
use unit::{Mode, SUBSCRIPT_OF_ASSIGNMENT};

const MAX_LENGTH: usize = 64 * 1024;
const MAX_DEPTH: usize = 32;

/// Why a script cannot be told apart.
#[derive(Debug, Clone, Copy, PartialEq, thiserror::Error)]
pub enum Opaque {
    #[error("command-substitution")]
    Substitution,
    #[error("compound-command")]
    Compound,
    #[error("dynamic-execution")]
    Dynamic,
    #[error("heredoc")]
    Heredoc,
    #[error("invalid-redirect")]
    Redirect,
    #[error("invalid-structure")]
    Structure,
    #[error("unsupported-escape")]
    UnknownEscape,
    #[error("unterminated-escape")]
    Escape,
    #[error("unterminated-quote")]
    Quote,
}

type Found<T> = Result<T, Opaque>;

/// Which shell reads the script. `Posix` stands for every shell but the two, and is right for all of them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Dialect {
    Bash,
    Zsh,
    Posix,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Command {
    pub text: String,
    /// The words without quotes. Expansions are still in there as they are written.
    pub words: Vec<String>,
    pub raw: Vec<String>,
    /// It only declares variables, as `export A=1`.
    pub declares: bool,
    /// How many words stand before the first redirection, if some follow it.
    pub before_redirect: Option<usize>,
    /// There is no command, only a redirection, which ends here.
    pub redirect_end: Option<usize>,
}

/// Finds the commands in `script`.
pub fn scan(script: &str, dialect: Dialect) -> Found<Vec<Command>> {
    if script.len() > MAX_LENGTH {
        return Err(Opaque::Structure);
    }
    let mut scanner = Scanner::new(dialect);
    let list = scanner.list(script, 0, 0, Close::End, None, None)?;
    if scanner.may_run_a_value() {
        return Err(Opaque::Dynamic);
    }
    Ok(list.commands.into_iter().map(|id| std::mem::take(&mut scanner.commands[id])).collect())
}

/// What is known about the script as a whole.
struct Scanner {
    dialect: Dialect,
    /// How many more steps the scan may take.
    remaining: usize,
    /// All commands. Lists hold their positions, because a heredoc can still add to one.
    commands: Vec<Command>,
    /// Whether a value bound to a variable holds parts of an expansion: `$`, `(` and `[`.
    bound_dollar: bool,
    bound_open: bool,
    bound_bracket: bool,
    /// Whether something later evaluates such a value.
    sink_bracket: bool,
    sink_variable: bool,
    sink_eval: bool,
    /// How many subscripts are open: they can be nested without any commands in between.
    subscripts: usize,
}

/// A word, the literal text in it, and the literal text of its command substitutions, which stands for their output.
#[derive(Debug, Clone, Default)]
struct Text {
    word: String,
    literal: String,
    output: String,
}

impl Text {
    fn push(&mut self, text: &str) {
        self.word.push_str(text);
        self.literal.push_str(text);
    }
}

/// How the shell evaluates a text.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Evaluation {
    Arithmetic,
    /// It names or binds a variable now.
    Binding,
    /// It is a value that a variable keeps for later.
    Deferred,
}

/// What ends a list of commands.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Close {
    End,
    Parenthesis,
    Brace,
    /// The end of `${ command; }`.
    NoFork,
}

struct List {
    commands: Vec<usize>,
    /// Where the closing character is.
    end: usize,
    /// Those whose text is still to come.
    heredocs: Vec<Heredoc>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    If,
    /// `while` and `until`
    While,
    /// `for` and `select`
    For,
    Case,
    Repeat,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    Header,
    Condition,
    Pattern,
    Body,
    Do,
}

/// A loop or a condition that is still open.
struct Structure {
    kind: Kind,
    phase: Phase,
    /// How many commands this part has.
    count: usize,
    saw_else: bool,
    saw_in: bool,
    pattern_started: bool,
    parenthesized: bool,
}

struct State<'a> {
    input: &'a str,
    commands: Vec<usize>,
    /// Commands inside of the words of the current one.
    nested: Vec<usize>,
    words: Vec<String>,
    raw: Vec<String>,
    heredocs: Vec<Heredoc>,
    structures: Vec<Structure>,
    text: Text,
    in_word: bool,
    word_start: usize,
    word_end: usize,
    command_start: Option<usize>,
    /// The position of the word that names the command.
    name: Option<usize>,
    before_redirect: Option<usize>,
    redirect_end: Option<usize>,
    /// Dash reads `&>` as `&` and `>`, so words after this many start another command there.
    before_ampersand: Option<usize>,
    assignment: bool,
    /// The word has quotes or escapes, so it is no assignment.
    quoted: bool,
    invalid: Option<Opaque>,
    redirect_target: bool,
    duplicates: bool,
    here_string: bool,
    has_redirect: bool,
    has_file_redirect: bool,
    /// A block or a loop just ended here.
    compound_end: bool,
    /// An operator such as `&&` waits for its right side.
    dangling: bool,
    /// Gets the literal text of all words, if this list is a command substitution.
    outer: Option<&'a mut Text>,
}

const REDIRECTS: &[&str] = &["&>>", "&>", "<<<", "<<-", "<<", "<>", "<&", ">&", ">|", ">>", ">", "<"];
const OPERATORS: &[&str] = &["&&", "||", "|&"];
const ZSH_OPERATORS: &[&str] = &["&&", "||", "|&", "&!", "&|"];
const CASE_OPERATORS: &[&str] = &[";;&", ";;", ";&", ";|", "&&", "||", "|&"];
const ZSH_CASE_OPERATORS: &[&str] = &[";;&", ";;", ";&", ";|", "&&", "||", "|&", "&!", "&|"];

/// Builtins that bind their operands to variables, or read them as names of variables.
#[rustfmt::skip]
const BINDING: &[&str] = &[
    "declare", "typeset", "local", "export", "readonly", "private", "unset", "read", "getln", "vared", "getopts",
    "mapfile", "readarray", "compgen", "zparseopts", "zregexparse", "zformat", "zstyle", "zstat", "stat",
];
const ASSIGNING: &[&str] = &["declare", "typeset", "export", "readonly", "local"];
const DECLARING: &[&str] = &["declare", "typeset", "export", "readonly", "local", "unset", "unsetenv"];
const WRAPPERS: &[&str] = &["builtin", "command", "time", "coproc", "!"];
const ZSH_WRAPPERS: &[&str] = &["noglob", "nocorrect", "exec", "-"];
const ZSH_ARITHMETIC: &[&str] = &["integer", "float", "exit", "return", "shift", "break", "continue", "bye", "logout"];

macro_rules! pattern {
    ($(#[$about:meta])* $name:ident, $text:expr) => {
        $(#[$about])*
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($text).unwrap());
    };
}
use pattern;

pattern!(EXPANSION, r"\$(?:\\.|\\\n)*[({]|`");
pattern!(ESCAPE, r"\\(?:x[\da-fA-F]{1,2}|[0-7]{1,3}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8})");
pattern!(ZSH_TABLE, r"^(?:-[A-Za-z]*v)?(?:(?:dis_)?(?:functions|[gs]?aliases)|options|commands)(?:\+?=|\[|$)");
pattern!(SETS_ARRAY, r"^[-+][A-Za-z0-9]*A");
pattern!(SETS_KEYWORD, r"^-[A-Za-z0-9]*k");
pattern!(SETS_OPTION, r"^[-+][A-Za-z0-9]*o");
pattern!(OPTION_BY_PATTERN, r"^-[A-Za-z0-9]*m");
pattern!(OPTION_LETTERS, r"(?i)^[-+][a-z0-9]*?o");
pattern!(EVALUATING_OPTION, r"^(?:no)?(?:globsubst|kshglob|promptsubst|promptvars|aliases)$");
pattern!(PRINTS_TO_VARIABLE, r"^-[A-Za-z]*v");
pattern!(WAITS_INTO_VARIABLE, r"^-[nf]*p");
pattern!(EXEC_NAME, r"^-[cl]*a$");
pattern!(DESCRIPTOR, r"^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$");
pattern!(DUPLICATE, r"^(?:[0-9]+-?|-)$");
#[rustfmt::skip]
pattern!(
    /// Qualifiers of a file pattern that run no code.
    ZSH_QUALIFIER, concat!(
    r"^(\((?:[/F.@=*rwxAIERWsStUG^MTNDn-]|[oO][nLlamcdN]|[amc][Mwhmsd]?[-+]?[0-9]+|L[kKmMpPgGtT]?[-+]?[0-9]+|",
    r"[lY][-+]?[0-9]+|\[[-+]?[0-9]+(?:,[-+]?[0-9]+)?\]|,)+\))(?:\\\n)*(?:[ \t\n;&|<>)]|$)",
));

impl Scanner {
    fn new(dialect: Dialect) -> Self {
        Self {
            dialect,
            remaining: MAX_LENGTH * MAX_DEPTH,
            commands: vec![],
            bound_dollar: false,
            bound_open: false,
            bound_bracket: false,
            sink_bracket: false,
            sink_variable: false,
            sink_eval: false,
            subscripts: 0,
        }
    }

    fn is_bash(&self) -> bool {
        self.dialect == Dialect::Bash
    }

    fn may_run_a_value(&self) -> bool {
        let bracket = self.bound_bracket || self.sink_bracket;
        self.bound_dollar && self.bound_open && (self.sink_eval || bracket && self.sink_variable)
    }

    fn spend(&mut self) -> Found<()> {
        self.remaining = self.remaining.checked_sub(1).ok_or(Opaque::Structure)?;
        Ok(())
    }

    /// Reads commands from `start` on, up to what `close` says. A block shares the heredocs of its parent.
    fn list(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        close: Close,
        shared: Option<Vec<Heredoc>>,
        outer: Option<&mut Text>,
    ) -> Found<List> {
        if depth > MAX_DEPTH {
            return Err(Opaque::Structure);
        }
        let shares = shared.is_some();
        let mut state = State::new(input, start, shared.unwrap_or_default(), outer);
        let mut index = start;
        while let Some(c) = at(input, index) {
            self.spend()?;
            // The shell joins lines before it reads anything else.
            if input[index..].starts_with("\\\n") {
                index += 2;
                continue;
            }
            if !state.in_word {
                state.word_start = index;
                if matches!(c, ' ' | '\t') {
                    index += 1;
                    continue;
                }
                if c == '}' {
                    let ends = state.words.is_empty()
                        && !state.redirect_target
                        && matches!(close, Close::Brace | Close::NoFork)
                        && state.structures.is_empty()
                        && (shares || state.heredocs.is_empty())
                        && (close == Close::NoFork || ends_word(input, index + 1));
                    return match ends {
                        true => self.close(state, index),
                        false if state.structures.is_empty() => Err(Opaque::Structure),
                        false => Err(Opaque::Compound),
                    };
                }
                if let Some(next) = self.command_start(&mut state, index, depth)? {
                    index = next;
                    continue;
                }
            }
            let next = at(input, index + c.len_utf8());
            if c == '\\' && next.is_none() {
                return Err(Opaque::Escape);
            }
            let quotes = matches!(c, '\'' | '"' | '\\') || c == '$' && matches!(next, Some('\'' | '"'));
            if !state.assignment && quotes {
                state.quoted = true;
            }
            let in_pattern = state.structures.last().is_some_and(|open| open.phase == Phase::Pattern);
            let word = &state.text.word;
            let array = matches!(c, '=' | '(')
                && state.assignment
                && word.len() > 1
                && word.ends_with('=')
                && !word.ends_with("==")
                && state.name.is_none_or(|name| ASSIGNING.contains(&state.raw[name].as_str()));
            if c == '=' && (!state.in_word || array) && next == Some('(') {
                let end = self.nested(input, index + 2, depth, &mut state.nested, Close::Parenthesis, None)?;
                state.take(index, end, false);
                index = end;
                continue;
            }
            if matches!(c, '\\' | '$' | '\'' | '"' | '`' | '<' | '>') {
                let bracket = !state.assignment
                    && state.name.is_some()
                    && !state.raw.first().is_some_and(|word| DECLARING.contains(&word.as_str()));
                let State { nested, text, .. } = &mut state;
                if let Some(end) = self.unit(input, index, depth, nested, Mode::Word, bracket, Some(text))? {
                    state.in_word = true;
                    state.word_end = end.min(input.len());
                    index = end;
                    continue;
                }
            }
            let names_variable = !state.assignment && !state.quoted && state.name.is_none();
            if c == '[' && !in_pattern && names_variable && is_name(&state.text.word) {
                let (mut inside, mut text) = (vec![], Text::default());
                let span = &SUBSCRIPT_OF_ASSIGNMENT;
                let end = self.subscript(input, index + 1, depth, &mut inside, span, &mut text)?;
                if operator(input, end, &["+=", "="])?.is_some() {
                    // Dash has no arrays, and splits the expansions in here into words.
                    if self.dialect == Dialect::Posix && input[index..end].contains(['$', '`']) {
                        return Err(Opaque::Structure);
                    }
                    state.nested.extend(inside);
                    state.assignment = true;
                    state.take(index, end, false);
                    index = end;
                    continue;
                }
            }
            let extended = (in_pattern || self.is_bash()) && state.text.word.ends_with(['?', '*', '+', '@', '!']);
            if c == '(' && (array || extended) {
                let end = self.group_of_words(input, index, depth + 1, &mut state.nested, array)?;
                if state.crosses_heredoc(index, end) {
                    return Err(Opaque::Heredoc);
                }
                // Zsh ends an array here, so that text right after it is another command.
                if array && at(input, end).is_some_and(|after| !" \t\n;&|<>)".contains(after)) {
                    return Err(Opaque::Structure);
                }
                state.take(index, end, false);
                index = end;
                continue;
            }
            if c == '#' && !state.in_word {
                match input[index..].find('\n') {
                    Some(length) => index += length,
                    None => break,
                }
                continue;
            }
            match c {
                '<' | '>' | '&' | '|' | ';' | '\n' => {
                    index = self.separator(&mut state, index, depth)?;
                    continue;
                }
                ')' if in_pattern => {
                    self.finish_word(&mut state);
                    continue;
                }
                ')' => {
                    let open = !shares && !state.heredocs.is_empty();
                    if close != Close::Parenthesis || !state.structures.is_empty() || open {
                        return Err(Opaque::Compound);
                    }
                    return self.close(state, index);
                }
                '(' if self.dialect == Dialect::Zsh && state.in_word && !in_pattern => {
                    let Some(qualifier) = ZSH_QUALIFIER.captures(&input[index..]) else { return Err(Opaque::Dynamic) };
                    let end = index + qualifier[1].len();
                    state.take(index, end, true);
                    index = end;
                    continue;
                }
                '(' if state.in_word => return Err(Opaque::Dynamic),
                '(' => return Err(Opaque::Compound),
                ' ' | '\t' => {
                    self.finish_word(&mut state);
                    index += 1;
                    continue;
                }
                c if is_space(c) => return Err(Opaque::Structure),
                _ => {}
            }
            if c == '=' && !state.assignment && !state.quoted {
                let name = &state.text.word;
                state.assignment = is_name(name.strip_suffix('+').unwrap_or(name));
            }
            state.take(index, index + c.len_utf8(), true);
            index += c.len_utf8();
        }
        match close {
            Close::Parenthesis => Err(Opaque::Substitution),
            Close::Brace | Close::NoFork => Err(Opaque::Structure),
            Close::End if !state.heredocs.is_empty() => Err(Opaque::Heredoc),
            Close::End => self.close(state, input.len()),
        }
    }

    fn close(&mut self, mut state: State, end: usize) -> Found<List> {
        if !self.end_list(&mut state) {
            return Err(Opaque::Structure);
        }
        match state.invalid {
            Some(reason) => Err(reason),
            None if !state.structures.is_empty() => Err(Opaque::Compound),
            None => Ok(List { commands: state.commands, end, heredocs: state.heredocs }),
        }
    }

    /// Ends the current list. Says no if an operator still waits for a command.
    fn end_list(&mut self, state: &mut State) -> bool {
        if state.pending() {
            self.finish_command(state, false, true);
        }
        !state.dangling
    }

    /// Reads what stands between commands or words, and returns where to go on.
    fn separator(&mut self, state: &mut State, index: usize, depth: usize) -> Found<usize> {
        let input = state.input;
        let c = at(input, index).unwrap_or_default();
        let phase = state.structures.last().map(|open| (open.kind, open.phase));
        if matches!(c, '<' | '>' | '&')
            && let Some(sign) = operator(input, index, REDIRECTS)?
        {
            if phase.is_some_and(|(kind, phase)| kind == Kind::Case && phase != Phase::Body) {
                return Err(Opaque::Redirect);
            }
            return self.redirect(state, index, sign);
        }
        if phase.is_some_and(|(_, phase)| phase == Phase::Pattern) && c == '|' {
            self.finish_word(state);
            return Ok(index);
        }
        let in_case = phase == Some((Kind::Case, Phase::Body));
        let operators = match (self.dialect == Dialect::Zsh, in_case) {
            (true, true) => ZSH_CASE_OPERATORS,
            (true, false) => ZSH_OPERATORS,
            (false, true) => CASE_OPERATORS,
            (false, false) => OPERATORS,
        };
        let sign = operator(input, index, operators)?.unwrap_or(&input[index..=index]);
        if in_case && sign.starts_with(';') && sign.len() > 1 {
            if !self.end_list(state) {
                return Err(Opaque::Structure);
            }
            if let Some(open) = state.structures.last_mut() {
                (open.phase, open.pattern_started) = (Phase::Pattern, false);
            }
            return Ok(index + sign.len());
        }
        match phase {
            Some((Kind::Case, phase @ (Phase::Header | Phase::Pattern))) => {
                if sign != "\n" || phase == Phase::Pattern && (state.in_word || !state.words.is_empty()) {
                    return Err(Opaque::Compound);
                }
                self.finish_word(state);
                return self.read_heredocs(state, index, depth);
            }
            Some((Kind::For | Kind::Repeat, phase @ (Phase::Header | Phase::Do))) => {
                let saw_in = state.structures.last().is_some_and(|open| open.saw_in);
                let nothing = !saw_in && !state.in_word && state.words.is_empty();
                if !matches!(sign, ";" | "\n") || phase == Phase::Header && nothing {
                    return Err(Opaque::Compound);
                }
            }
            _ => {}
        }
        if sign == "\n" && !state.pending() {
            return self.read_heredocs(state, index, depth);
        }
        if sign == ";" && self.dialect == Dialect::Zsh && !state.pending() && !state.dangling {
            return Ok(index + 1);
        }
        self.finish_command(state, true, sign == "\n");
        if let Some(open) = state.structures.last_mut()
            && (open.kind, open.phase) == (Kind::For, Phase::Header)
        {
            open.phase = Phase::Do;
        }
        state.dangling = !(matches!(sign, ";" | "\n") || sign.starts_with('&') && sign != "&&");
        // The line break is read again, now for the heredocs.
        let again = sign == "\n" && !state.heredocs.is_empty();
        Ok(if again { index } else { index + sign.len() })
    }

    fn redirect(&mut self, state: &mut State, index: usize, sign: &str) -> Found<usize> {
        let input = state.input;
        let after = index + sign.len();
        state.has_redirect = true;
        state.command_start.get_or_insert(state.word_start);
        if state.redirect_target {
            state.reject(Opaque::Redirect);
        }
        if state.in_word && !state.quoted && DESCRIPTOR.is_match(&state.text.word) {
            state.text = Text::default();
            state.in_word = false;
        } else {
            self.finish_word(state);
        }
        if sign.starts_with('&') && self.dialect == Dialect::Posix {
            state.before_ampersand.get_or_insert(state.words.len());
        }
        if state.name.is_some() {
            state.before_redirect.get_or_insert(state.words.len());
        }
        if matches!(sign, "<<" | "<<-") {
            let Some((heredoc, end)) = self.delimiter(input, after, sign == "<<-") else {
                return Err(Opaque::Redirect);
            };
            state.has_file_redirect = true;
            let apart = at(input, after).is_none_or(|c| matches!(c, ' ' | '\t'));
            state.redirect_end.get_or_insert(if apart { after } else { end });
            state.heredocs.push(heredoc);
            state.word_end = end;
            (state.redirect_target, state.duplicates) = (false, false);
            return Ok(end);
        }
        if at(input, after).is_none_or(|c| matches!(c, ' ' | '\t' | '\n')) {
            state.redirect_end.get_or_insert(after);
        }
        state.redirect_target = true;
        state.duplicates = matches!(sign, "<&" | ">&");
        state.here_string = sign == "<<<";
        Ok(after)
    }

    fn finish_word(&mut self, state: &mut State) {
        if !state.in_word {
            return;
        }
        if state.text.word.contains("PS4") {
            self.sink_eval = true;
        }
        let evaluation = self.evaluation(state);
        let binds = state.assignment || evaluation == Some(Evaluation::Binding);
        let word = &state.text.word;
        let evaluates = !self.is_bash() && (word.contains("NULLCMD") || binds && ZSH_TABLE.is_match(word))
            || evaluation.is_some_and(|evaluation| self.evaluates(&state.text, evaluation));
        if evaluates {
            state.reject(Opaque::Dynamic);
        }
        if state.text.word != state.text.literal
            && matches!(self.builtin(state).1, Some("declare" | "typeset" | "local"))
        {
            self.sink_eval = true;
        }
        let text = std::mem::take(&mut state.text);
        if let Some(outer) = &mut state.outer {
            outer.output.push_str(&format!(" {} {}", text.literal, text.output));
        }
        let raw = state.since(state.word_start);
        if state.redirect_target {
            if !state.duplicates || !DUPLICATE.is_match(raw) {
                state.has_file_redirect = true;
            }
            state.redirect_end.get_or_insert(state.word_end);
        } else if let Some(open) = state.structures.last_mut()
            && (open.kind, open.phase) == (Kind::Repeat, Phase::Header)
        {
            open.phase = Phase::Do;
        } else {
            if !state.assignment {
                state.name.get_or_insert(state.words.len());
            }
            state.command_start.get_or_insert(state.word_start);
            state.words.push(text.word);
            state.raw.push(raw.to_owned());
        }
        (state.redirect_target, state.duplicates, state.here_string) = (false, false, false);
        (state.in_word, state.assignment, state.quoted) = (false, false, false);
    }

    /// How the shell evaluates the literal text of the current word.
    fn evaluation(&self, state: &State) -> Option<Evaluation> {
        use Evaluation::{Arithmetic, Binding, Deferred};
        if state.redirect_target {
            return state.here_string.then_some(Deferred);
        }
        match state.structures.last() {
            Some(open) if (open.kind, open.phase) == (Kind::Repeat, Phase::Header) => return Some(Arithmetic),
            Some(open) if (open.kind, open.phase, open.saw_in) == (Kind::For, Phase::Header, true) => {
                return Some(Deferred);
            }
            _ => {}
        }
        if state.name.is_none() {
            return state.assignment.then_some(Deferred);
        }
        let (position, Some(command)) = self.builtin(state) else { return None };
        let options = &state.words[position + 1..];
        let word = state.text.word.as_str();
        let last = state.words.last().map_or("", String::as_str);
        match command {
            "let" => Some(Arithmetic),
            _ if !self.is_bash() && ZSH_ARITHMETIC.contains(&command) => Some(Arithmetic),
            "set" => Some(if options.iter().any(|word| SETS_ARRAY.is_match(word)) { Binding } else { Deferred }),
            _ if BINDING.contains(&command) => {
                if options.iter().any(|word| word.starts_with('-') && word.contains(['E', 'F', 'i', 'n'])) {
                    return Some(Arithmetic);
                }
                // A plain `name=value` binds a text, unless Bash reads it again for an array that is there already.
                let plain = state.assignment
                    && ASSIGNING.contains(&command)
                    && !options.iter().any(|word| word.starts_with('-'))
                    && (matches!(command, "export" | "readonly")
                        || self.dialect == Dialect::Zsh
                        || !["=(", "=$", "=`"].iter().any(|start| word.contains(start)));
                Some(if plain { Deferred } else { Binding })
            }
            "printf" | "print" => {
                let to_variable = |word: &str| match command {
                    "print" => PRINTS_TO_VARIABLE.is_match(word),
                    _ => word.starts_with("-v"),
                };
                (options.iter().any(|word| to_variable(word)) || to_variable(word)).then_some(Binding)
            }
            "wait" => {
                let before =
                    WAITS_INTO_VARIABLE.is_match(last) && last.ends_with('p') && last.matches('p').count() == 1;
                (WAITS_INTO_VARIABLE.is_match(word) || before).then_some(Binding)
            }
            "test" | "[" if last == "-v" => Some(Binding),
            "test" | "[" if last == "-t" && !self.is_bash() => Some(Arithmetic),
            _ => None,
        }
    }

    /// The word that names the builtin which runs, after wrappers such as `command` and their options.
    fn builtin<'s>(&self, state: &'s State) -> (usize, Option<&'s str>) {
        let word = |position: usize| state.words.get(position).map(String::as_str);
        let Some(mut position) = state.name else { return (0, None) };
        while let Some(wrapper) = word(position)
            && (WRAPPERS.contains(&wrapper) || !self.is_bash() && ZSH_WRAPPERS.contains(&wrapper))
        {
            position += 1;
            while let Some(option) = word(position)
                && wrapper != "-"
                && option.starts_with('-')
            {
                position += if wrapper == "exec" && EXEC_NAME.is_match(option) { 2 } else { 1 };
            }
        }
        (position, word(position))
    }

    /// Ends a command. `boundary` says that an operator follows, `newline` that the line is over.
    fn finish_command(&mut self, state: &mut State, boundary: bool, newline: bool) {
        self.finish_word(state);
        if state.redirect_target {
            state.reject(Opaque::Redirect);
        }
        state.redirect_target = false;
        if state.compound_end && !state.words.is_empty() {
            state.reject(Opaque::Structure);
        }
        let in_header = state.in_header();
        if state.name.is_some_and(|name| state.words[name].is_empty()) {
            state.reject(Opaque::Structure);
        }
        let owner = match (state.name, state.command_start) {
            (Some(name), Some(start)) if !in_header => {
                if self.changes_the_rules(state) {
                    state.reject(Opaque::Dynamic);
                }
                Some(self.simple_command(state, name, start))
            }
            (None, Some(start)) if !in_header => self.lone_redirect(state, start),
            _ => None,
        };
        if let Some(owner) = owner {
            state.commands.push(owner);
        }
        for heredoc in &mut state.heredocs {
            if !heredoc.owned && newline {
                heredoc.command = owner.zip(state.command_start);
            }
            heredoc.owned = true;
        }
        let nothing = state.words.is_empty() && !state.has_redirect;
        if boundary && nothing && !state.compound_end && !in_header {
            state.reject(Opaque::Structure);
        }
        if state.before_ampersand.is_some_and(|before| state.words.len() > before) {
            state.reject(Opaque::Redirect);
        }
        state.commands.append(&mut state.nested);
        if !in_header && !nothing {
            state.count();
        }
        state.words.clear();
        state.raw.clear();
        (state.name, state.command_start) = (None, None);
        (state.duplicates, state.has_redirect, state.has_file_redirect) = (false, false, false);
        (state.before_redirect, state.redirect_end, state.before_ampersand) = (None, None, None);
        (state.compound_end, state.dangling) = (false, false);
    }

    fn simple_command(&mut self, state: &State, name: usize, start: usize) -> usize {
        let text = trim(state.since(start)).to_owned();
        let first = state.raw[0].as_str();
        self.commands.push(Command {
            declares: name == 0 && !state.has_redirect && DECLARING.contains(&first) && text.starts_with(first),
            words: state.words[name..].to_vec(),
            raw: state.raw[name..].to_vec(),
            before_redirect: state.before_redirect.filter(|count| *count < state.words.len()).map(|count| count - name),
            redirect_end: None,
            text,
        });
        self.commands.len() - 1
    }

    /// A redirection without a command, or after a block.
    fn lone_redirect(&mut self, state: &State, start: usize) -> Option<usize> {
        if !state.has_file_redirect && (!state.has_redirect || state.compound_end) {
            return None;
        }
        let span = state.since(start);
        let leading = span.len() - span.trim_start_matches([' ', '\t', '\n']).len();
        let text = trim(span);
        if text.is_empty() {
            return None;
        }
        let end = state.redirect_end.map_or(text.len(), |end| end.saturating_sub(start + leading).clamp(1, text.len()));
        let end = text.floor_char_boundary(end);
        let sign = vec![text[..end].to_owned()];
        self.commands.push(Command {
            text: text.to_owned(),
            words: sign.clone(),
            raw: sign,
            redirect_end: Some(end),
            ..Command::default()
        });
        Some(self.commands.len() - 1)
    }

    /// Whether the command makes the shell read later ones in another way, or runs its arguments.
    fn changes_the_rules(&mut self, state: &mut State) -> bool {
        let (position, Some(name)) = self.builtin(state) else { return false };
        let arguments = &state.words[position + 1..];
        let any = |test: &dyn Fn(&str) -> bool| arguments.iter().any(|word| test(word));
        if name == "eval" {
            self.sink_eval = true;
        }
        let sets_option = match name {
            "setopt" | "unsetopt" => true,
            "set" => any(&|word| SETS_OPTION.is_match(word)),
            _ => false,
        };
        let evaluating = |word: &str| {
            let option = OPTION_LETTERS.replace(word, "").to_lowercase().replace(['_', '-'], "");
            OPTION_BY_PATTERN.is_match(word) || EVALUATING_OPTION.is_match(&option)
        };
        let changes = match name {
            "set" if any(&|word| SETS_KEYWORD.is_match(word) || word == "keyword") => true,
            // Dash expands an alias from the same script, and that can be any command.
            "alias" => any(&|word| word.contains('=')),
            "emulate" => !self.is_bash(),
            "compgen" => {
                self.dialect != Dialect::Zsh && any(&|word| word.starts_with('-') && word.contains(['C', 'F']))
            }
            _ => !self.is_bash() && sets_option && any(&evaluating),
        };
        if BINDING.contains(&name) {
            for heredoc in &mut state.heredocs {
                // Those that an earlier command brought keep what they are.
                heredoc.binds.get_or_insert(true);
            }
        }
        changes
    }

    /// Whether evaluating `text` can run a command that is written in it. Also notes what it does to variables, since
    /// a value can be evaluated much later.
    fn evaluates(&mut self, text: &Text, evaluation: Evaluation) -> bool {
        let combined = format!("{} {}", text.literal, text.output);
        let expands = EXPANSION.is_match(&combined);
        // Escapes can turn into anything, through $'…' or a printf in a substitution.
        let hides = expands || ESCAPE.is_match(&combined);
        self.bound_dollar |= hides || text.literal.contains(['$', '`']);
        self.bound_open |= hides || text.literal.contains(['(', '{', '`']);
        let bracket = combined.contains('[');
        self.bound_bracket |= hides || bracket || !text.output.trim().is_empty();
        if evaluation == Evaluation::Deferred {
            return false;
        }
        self.sink_bracket |= bracket || text.word.contains('[');
        self.sink_variable |= match evaluation {
            Evaluation::Arithmetic => names_a_variable(&text.word),
            _ => bracket || text.word.contains('$'),
        };
        expands && (evaluation == Evaluation::Arithmetic || bracket)
    }
}

impl<'a> State<'a> {
    fn new(input: &'a str, start: usize, heredocs: Vec<Heredoc>, outer: Option<&'a mut Text>) -> Self {
        Self {
            input,
            commands: vec![],
            nested: vec![],
            words: vec![],
            raw: vec![],
            heredocs,
            structures: vec![],
            text: Text::default(),
            in_word: false,
            word_start: start,
            word_end: start,
            command_start: None,
            name: None,
            before_redirect: None,
            redirect_end: None,
            before_ampersand: None,
            assignment: false,
            quoted: false,
            invalid: None,
            redirect_target: false,
            duplicates: false,
            here_string: false,
            has_redirect: false,
            has_file_redirect: false,
            compound_end: false,
            dangling: false,
            outer,
        }
    }

    /// The input from `start` to the end of the last word. That can lie before `start`, if the word is empty.
    fn since(&self, start: usize) -> &'a str {
        self.input.get(start..self.word_end).unwrap_or_default()
    }

    /// The first problem is the one to tell.
    fn reject(&mut self, reason: Opaque) {
        self.invalid.get_or_insert(reason);
    }

    /// Adds a piece of the input to the current word.
    fn take(&mut self, start: usize, end: usize, literal: bool) {
        let piece = &self.input[start..end];
        match literal {
            true => self.text.push(piece),
            false => self.text.word.push_str(piece),
        }
        self.in_word = true;
        self.word_end = end;
    }

    /// Notes that the innermost loop or condition has one more command.
    fn count(&mut self) {
        if let Some(open) = self.structures.last_mut() {
            open.count += 1;
        }
    }

    fn in_header(&self) -> bool {
        self.structures.last().is_some_and(|open| matches!(open.phase, Phase::Header | Phase::Pattern | Phase::Do))
    }

    fn at_command_start(&self) -> bool {
        self.words.is_empty() && !self.has_redirect && !self.compound_end && !self.in_header()
    }

    fn pending(&self) -> bool {
        self.in_word || !self.words.is_empty() || self.has_redirect || self.compound_end
    }

    /// Whether a line ends in here, which would start the text of a heredoc.
    fn crosses_heredoc(&self, start: usize, end: usize) -> bool {
        !self.heredocs.is_empty() && self.input[start..end].contains('\n')
    }
}

fn at(input: &str, index: usize) -> Option<char> {
    input.get(index..)?.chars().next()
}

/// Skips line breaks that a backslash takes away.
fn skip_joins(input: &str, mut index: usize) -> usize {
    while input.get(index..).is_some_and(|rest| rest.starts_with("\\\n")) {
        index += 2;
    }
    index
}

/// Whether a word would end at `index`.
fn ends_word(input: &str, index: usize) -> bool {
    at(input, skip_joins(input, index)).is_none_or(|c| " \t\n;&|()<>".contains(c))
}

fn space_follows(input: &str, index: usize) -> bool {
    matches!(at(input, skip_joins(input, index)), Some(' ' | '\t' | '\n'))
}

fn is_name(word: &str) -> bool {
    word.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && word.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// What JavaScript, and so the original, takes for space.
fn is_space(c: char) -> bool {
    c.is_whitespace() && c != '\u{85}' || c == '\u{feff}'
}

fn trim(text: &str) -> &str {
    text.trim_matches([' ', '\t', '\n'])
}

/// Whether arithmetic reads a variable: a name, or an expansion other than `$?`, `$#`, `$!`, `$-` and `$$`.
fn names_a_variable(word: &str) -> bool {
    word.contains(|c: char| c.is_ascii_alphabetic() || c == '_')
        || word.match_indices('$').any(|(index, _)| {
            let after = &word[index + 1..];
            !after.starts_with(['?', '#', '!', '-']) && (!after.starts_with('$') || after.starts_with("$["))
        })
}

/// The first of `signs` that stands at `index`. Shells disagree about one that is split over two lines.
fn operator<'s>(input: &str, index: usize, signs: &[&'s str]) -> Found<Option<&'s str>> {
    let mut found = String::new();
    let mut cursor = index;
    while found.len() < 3
        && let Some(c) = at(input, skip_joins(input, cursor))
    {
        cursor = skip_joins(input, cursor) + c.len_utf8();
        found.push(c);
    }
    match signs.iter().find(|sign| found.starts_with(**sign)) {
        Some(sign) if !input[index..].starts_with(sign) => Err(Opaque::Structure),
        sign => Ok(sign.copied()),
    }
}
