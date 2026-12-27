//! Loops, conditions, blocks and functions.

use super::unit::{ARITHMETIC, ARITHMETIC_OF_FOR, Mode, Span};
use super::{
    Close, Evaluation, Found, Kind, MAX_DEPTH, Opaque, Phase, Scanner, State, Structure, Text, at, ends_word, is_space,
    operator, pattern, space_follows,
};
use super::{Dialect, LazyLock, Regex, ZSH_QUALIFIER};

const COMPARISONS: &[&str] = &["-eq", "-ne", "-lt", "-le", "-gt", "-ge"];
/// Words that look like the name of a function in `for (…)`, but are not.
const NO_FUNCTIONS: &[&str] =
    &["if", "for", "select", "case", "then", "elif", "else", "fi", "do", "done", "in", "esac"];

pattern!(WORD, r"^([A-Za-z_][A-Za-z0-9_]*)(?:\\\n)*(?:[ \t\n;|&()<>]|$)");
pattern!(BANG, r"^!(?:\\\n)*[ \t\n(]");
pattern!(DO, r"^(?:[ \t\n;]|\\\n|#[^\n]*(?:\n|$))*(?:do(?:\\\n)*(?:[ \t\n;{(]|$)|\{(?:\\\n)*[ \t\n])");
#[rustfmt::skip]
pattern!(
    /// `name ()` or `function name`, up to the body. The last group is the space before that.
    FUNCTION, concat!(
    r"^(function[ \t](?:[ \t]|\\\n)*)?([A-Za-z_][A-Za-z0-9_.:+@%-]*)?(?:[ \t]|\\\n)*(\([ \t]*\))?",
    r"((?:[ \t\n]|\\\n|#[^\n]*\n)*)",
));
#[rustfmt::skip]
pattern!(BODY, concat!(
    r"^(?:[{(]|\[\[(?:\\\n)*[ \t\n]|",
    r"(?:if|while|until|for|select|case|repeat)(?:\\\n)*(?:[ \t\n(]|$))",
));
#[rustfmt::skip]
pattern!(
    /// `coproc` or `time` before a block or a loop, which then is what runs.
    PREFIX, concat!(
    r"^(coproc(?:[ \t]|\\\n)+(?:--(?:[ \t]|\\\n)+)?(?:[A-Za-z_][A-Za-z0-9_]*(?:[ \t]|\\\n)+)?|",
    r"time(?:[ \t]|\\\n)+(?:-p(?:[ \t]|\\\n)+)?(?:--(?:[ \t]|\\\n)+)?)",
    r"(?:!(?:[ \t]|\\\n)*)*(?:[{(]|\[\[(?:\\\n)*[ \t\n]|(?:if|while|until|for|select|case|repeat)(?-u:\b))",
));

impl Scanner {
    /// Reads what can only stand where a command starts, and returns where to go on.
    pub(super) fn command_start(&mut self, state: &mut State, index: usize, depth: usize) -> Found<Option<usize>> {
        let input = state.input;
        let c = at(input, index).unwrap_or_default();
        let next = at(input, index + c.len_utf8());
        let no_words = state.words.is_empty();
        let open = state.structures.last().map(|open| (open.kind, open.phase));
        if let Some(open) = state.structures.last_mut()
            && open.phase == Phase::Pattern
        {
            match c {
                '(' if !open.pattern_started && no_words => {
                    open.pattern_started = true;
                    return Ok(Some(index + 1));
                }
                '|' | ')' if no_words => return Err(Opaque::Compound),
                '|' => {
                    open.pattern_started = true;
                    self.finish_word(state);
                    return Ok(Some(index + 1));
                }
                ')' => {
                    self.finish_command(state, false, false);
                    state.enter(Phase::Body);
                    return Ok(Some(index + 1));
                }
                _ => {}
            }
        }
        let for_header = open == Some((Kind::For, Phase::Header));
        if for_header && c == '(' && next != Some('(') {
            let end = self.group_of_words(input, index, depth + 1, &mut state.nested, true)?;
            if state.crosses_heredoc(index, end) {
                return Err(Opaque::Heredoc);
            }
            self.finish_command(state, false, false);
            match state.structures.last_mut() {
                Some(open) if DO.is_match(&input[end..]) => (open.phase, open.parenthesized) = (Phase::Do, true),
                // Zsh takes a command or a block right after the list.
                _ => _ = state.structures.pop(),
            }
            return Ok(Some(end));
        }
        let waits = matches!(c, '\n' | '#' | ';');
        if open == Some((Kind::Repeat, Phase::Do)) && !waits && word(input, index) != Some("do") {
            state.structures.pop();
        }
        if let Some(next) = self.keyword(state, index, depth)? {
            return Ok(Some(next));
        }
        let waits_for_do =
            state.structures.last().is_some_and(|open| (open.kind, open.phase) == (Kind::For, Phase::Do));
        if waits_for_do && !waits {
            if c != '{' || !space_follows(input, index + 1) {
                return Err(Opaque::Compound);
            }
            state.structures.pop();
        }
        let at_start = state.at_command_start();
        if at_start
            && c == '('
            && let Some(length) = function_head(&input[index..])
        {
            return Ok(Some(index + length));
        }
        if at_start && BANG.is_match(&input[index..]) {
            return Ok(Some(index + 1));
        }
        let double = match c {
            '(' | '[' if at_start || for_header => operator(input, index, &["((", "[["])?,
            _ => None,
        };
        if double == Some("((") {
            if for_header && !state.words.is_empty() {
                return Err(Opaque::Compound);
            }
            let span = if for_header { &ARITHMETIC_OF_FOR } else { &ARITHMETIC };
            if let Some(end) = self.double_parentheses(state, index, depth, for_header, span)? {
                return Ok(Some(end));
            }
            if for_header {
                return Err(Opaque::Structure);
            }
        }
        if at_start && (c == '(' || c == '{' && space_follows(input, index + 1)) {
            let close = if c == '{' { Close::Brace } else { Close::Parenthesis };
            let heredocs = std::mem::take(&mut state.heredocs);
            let block = self.list(input, index + 1, depth + 1, close, Some(heredocs), None)?;
            if input[index + 1..block.end].chars().all(is_space) {
                return Err(Opaque::Structure);
            }
            state.heredocs = block.heredocs;
            state.commands.extend(block.commands);
            state.count();
            state.compound_end = true;
            return Ok(Some(block.end + 1));
        }
        if at_start && double == Some("[[") && space_follows(input, index + 2) {
            let end = self.condition(input, index + 2, depth, &mut state.commands)?;
            if state.crosses_heredoc(index, end) {
                return Err(Opaque::Heredoc);
            }
            state.count();
            state.compound_end = true;
            return Ok(Some(end));
        }
        Ok(None)
    }

    /// Reads `((…))`; nothing if that is one block inside another.
    fn double_parentheses(
        &mut self,
        state: &mut State,
        index: usize,
        depth: usize,
        for_header: bool,
        span: &Span,
    ) -> Found<Option<usize>> {
        let input = state.input;
        let Some(end) = self.arithmetic(input, index + 2, depth, &mut state.commands, span)? else { return Ok(None) };
        if state.crosses_heredoc(index, end) {
            return Err(Opaque::Heredoc);
        }
        if for_header {
            if let Some(open) = state.structures.last_mut() {
                (open.phase, open.saw_in) = (Phase::Do, true);
            }
            return Ok(Some(end));
        }
        if self.dialect == Dialect::Posix {
            // Dash reads two blocks here, so both ways to read it count.
            let blocks = self.list(input, index + 1, depth + 1, Close::Parenthesis, None, None)?;
            if blocks.end + 1 != end {
                return Err(Opaque::Compound);
            }
            let is_known = |id: &usize| {
                let command = &self.commands[*id];
                let mut known = state.commands.iter().map(|id| &self.commands[*id]);
                known.any(|known| (&known.text, &known.words) == (&command.text, &command.words))
            };
            let more: Vec<_> = blocks.commands.into_iter().filter(|id| !is_known(id)).collect();
            state.commands.extend(more);
        }
        state.count();
        state.compound_end = true;
        Ok(Some(end))
    }

    /// Reads a word such as `if` or `done` where it has a meaning.
    fn keyword(&mut self, state: &mut State, index: usize, depth: usize) -> Found<Option<usize>> {
        let input = state.input;
        if !at(input, index).is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
            return Ok(None);
        }
        let token = word(input, index).unwrap_or_default();
        let end = Some(index + token.len());
        let words = state.words.len();
        let open = state.structures.last_mut();
        match (open, token) {
            (Some(open), "in") if (open.kind, open.phase) == (Kind::Case, Phase::Header) => {
                if words != 1 || state.has_redirect {
                    return Err(Opaque::Compound);
                }
                self.finish_command(state, false, false);
                if let Some(open) = state.structures.last_mut() {
                    (open.phase, open.pattern_started) = (Phase::Pattern, false);
                }
                return Ok(end);
            }
            (Some(open), "in")
                if open.kind == Kind::For
                    && !open.saw_in
                    && !open.parenthesized
                    && (open.phase == Phase::Do || open.phase == Phase::Header && words >= 1) =>
            {
                (open.phase, open.saw_in) = (Phase::Header, true);
                return Ok(end);
            }
            (Some(open), "esac") if open.phase == Phase::Pattern && !open.pattern_started && words == 0 => {
                state.leave();
                return Ok(end);
            }
            // `for name do` goes through the arguments.
            (Some(open), "do")
                if (open.kind, open.phase, open.saw_in) == (Kind::For, Phase::Header, false)
                    && words == 1
                    && !state.has_redirect =>
            {
                self.finish_command(state, false, false);
                if let Some(open) = state.structures.last_mut() {
                    open.phase = Phase::Do;
                }
            }
            _ => {}
        }
        let waits_for_do = state.structures.last().is_some_and(|open| open.phase == Phase::Do);
        if matches!(token, "then" | "elif" | "else" | "fi" | "do" | "done" | "esac")
            && state.words.is_empty()
            && !state.redirect_target
            && (!state.in_header() || token == "do" && waits_for_do)
        {
            // After a redirection only Zsh reads these as keywords.
            if state.has_redirect && self.dialect != Dialect::Zsh || !self.end_list(state) {
                return Err(Opaque::Compound);
            }
            let open = state.structures.last_mut().ok_or(Opaque::Compound)?;
            let some = open.count > 0;
            let is_loop = matches!(open.kind, Kind::For | Kind::While | Kind::Repeat);
            let fits = match token {
                "then" => open.kind == Kind::If && open.phase == Phase::Condition && some,
                "elif" | "else" => open.kind == Kind::If && open.phase == Phase::Body && some && !open.saw_else,
                "do" => {
                    is_loop && matches!(open.phase, Phase::Condition | Phase::Do) && (open.kind != Kind::While || some)
                }
                "fi" => open.kind == Kind::If && open.phase == Phase::Body && some,
                "done" => is_loop && open.phase == Phase::Body && some,
                _ => open.kind == Kind::Case && open.phase != Phase::Header,
            };
            if !fits {
                return Err(Opaque::Compound);
            }
            match token {
                "then" | "do" => state.enter(Phase::Body),
                "elif" => state.enter(Phase::Condition),
                "else" => {
                    open.saw_else = true;
                    state.enter(Phase::Body);
                }
                _ => state.leave(),
            }
            return Ok(end);
        }
        if !state.at_command_start() {
            return Ok(None);
        }
        if let Some(length) = function_head(&input[index..]) {
            return Ok(Some(index + length));
        }
        let kind = match token {
            "if" => Kind::If,
            "while" | "until" => Kind::While,
            "for" | "select" => Kind::For,
            "case" => Kind::Case,
            "repeat" if !self.is_bash() => Kind::Repeat,
            "coproc" | "time" => return Ok(PREFIX.captures(&input[index..]).map(|found| index + found[1].len())),
            _ => return Ok(None),
        };
        if depth + state.structures.len() >= MAX_DEPTH {
            return Err(Opaque::Compound);
        }
        state.structures.push(Structure {
            kind,
            phase: if matches!(kind, Kind::If | Kind::While) { Phase::Condition } else { Phase::Header },
            count: 0,
            saw_else: false,
            saw_in: false,
            pattern_started: false,
            parenthesized: false,
        });
        // The loop itself is what an operator before it waited for.
        state.dangling = false;
        Ok(end)
    }

    /// Reads `[[ … ]]` after its start.
    fn condition(&mut self, input: &str, start: usize, depth: usize, commands: &mut Vec<usize>) -> Found<usize> {
        let mut words: Vec<Text> = vec![];
        let (mut text, mut in_word, mut has_word) = (Text::default(), false, false);
        let (mut depth_of_groups, mut depth_of_pattern) = (0, 0);
        let sign = |c: char| Text { word: c.into(), ..Text::default() };
        let mut index = start;
        while let Some(c) = at(input, index) {
            self.spend()?;
            if input[index..].starts_with("\\\n") {
                index += 2;
                continue;
            }
            if !in_word && has_word {
                words.push(std::mem::take(&mut text));
                has_word = false;
            }
            if !in_word && c == ']' && operator(input, index, &["]]"])?.is_some() && ends_word(input, index + 2) {
                if depth_of_groups != 0 {
                    return Err(Opaque::Structure);
                }
                return if self.runs_a_condition(&words) { Err(Opaque::Dynamic) } else { Ok(index + 2) };
            }
            match c {
                '#' if !in_word => {
                    index += input[index..].find('\n').ok_or(Opaque::Structure)? + 1;
                    continue;
                }
                ' ' | '\t' | '\n' => {
                    in_word &= depth_of_pattern > 0;
                    index += 1;
                    continue;
                }
                ';' => return Err(Opaque::Structure),
                '(' | ')' => {
                    let compares = words.last().is_some_and(|word| matches!(&*word.word, "=" | "==" | "!=" | "=~"));
                    let in_pattern = depth_of_pattern > 0 || c == '(' && compares;
                    let step = if c == '(' { 1 } else { -1 };
                    depth_of_groups += step;
                    if depth_of_groups < 0 {
                        return Err(Opaque::Structure);
                    }
                    if in_pattern {
                        depth_of_pattern += step;
                        (in_word, has_word) = (true, true);
                        text.push(c.encode_utf8(&mut [0; 4]));
                    } else {
                        if std::mem::take(&mut has_word) {
                            words.push(std::mem::take(&mut text));
                        }
                        words.push(sign(c));
                        in_word = false;
                    }
                    index += 1;
                    continue;
                }
                _ => {}
            }
            let end = self.unit(input, index, depth, commands, Mode::Word, true, Some(&mut text))?;
            if end.is_none() && depth_of_pattern == 0 && matches!(c, '&' | '|' | '<' | '>') {
                if std::mem::take(&mut has_word) {
                    words.push(std::mem::take(&mut text));
                }
                words.push(sign(c));
                in_word = false;
                index += 1;
                continue;
            }
            (in_word, has_word) = (true, true);
            if end.is_none() {
                text.push(c.encode_utf8(&mut [0; 4]));
            }
            index = end.unwrap_or(index + c.len_utf8());
        }
        Err(Opaque::Structure)
    }

    /// `-v` names a variable, comparisons of numbers evaluate both sides, and Zsh evaluates what follows `-t`.
    fn runs_a_condition(&mut self, words: &[Text]) -> bool {
        (0..words.len()).any(|position| {
            let word = |position: Option<usize>| position.and_then(|at| words.get(at)).map_or("", |text| &*text.word);
            let (before, after) = (word(position.checked_sub(1)), word(Some(position + 1)));
            if before == "-v" && self.evaluates(&words[position], Evaluation::Binding) {
                return true;
            }
            let arithmetic =
                !self.is_bash() && before == "-t" || COMPARISONS.contains(&before) || COMPARISONS.contains(&after);
            arithmetic && self.evaluates(&words[position], Evaluation::Arithmetic)
        })
    }

    /// Reads a list in parentheses: the values of an array, or a pattern such as `@(a|b)`.
    pub(super) fn group_of_words(
        &mut self,
        input: &str,
        start: usize,
        depth: usize,
        commands: &mut Vec<usize>,
        array: bool,
    ) -> Found<usize> {
        if depth > MAX_DEPTH {
            return Err(Opaque::Substitution);
        }
        let mut text = Text::default();
        let mut in_word = false;
        let mut index = start + 1;
        while let Some(c) = at(input, index) {
            self.spend()?;
            let rest = &input[index..];
            if rest.starts_with("\\\n") {
                index += 2;
                continue;
            }
            if array && matches!(c, ')' | ' ' | '\t' | '\n') {
                self.evaluates(&text, Evaluation::Deferred);
                text.literal.clear();
                text.output.clear();
            }
            match c {
                ')' => return Ok(index + 1),
                '#' if array && !in_word => {
                    index += rest.find('\n').ok_or(Opaque::Substitution)? + 1;
                    continue;
                }
                ' ' | '\t' => {
                    in_word = false;
                    index += 1;
                    continue;
                }
                '\n' if array => {
                    in_word = false;
                    index += 1;
                    continue;
                }
                '(' if array && in_word && self.dialect == Dialect::Zsh => {
                    let qualifier = ZSH_QUALIFIER.captures(rest).ok_or(Opaque::Substitution)?;
                    text.literal.push_str(&qualifier[1]);
                    index += qualifier[1].len();
                    continue;
                }
                '\n' | ';' | '&' => return Err(Opaque::Substitution),
                '|' | '(' if array => return Err(Opaque::Substitution),
                _ => {}
            }
            in_word = true;
            let end = match c {
                '=' if array && rest.starts_with("=(") => {
                    Some(self.nested(input, index + 2, depth, commands, Close::Parenthesis, None)?)
                }
                '(' => Some(self.group_of_words(input, index, depth + 1, commands, array)?),
                '[' => {
                    let inside = &mut Text::default();
                    Some(self.subscript(input, index + 1, depth, commands, &super::unit::SUBSCRIPT, inside)?)
                }
                _ => self.unit(input, index, depth, commands, Mode::Word, false, array.then_some(&mut text))?,
            };
            if end.is_none() {
                text.literal.push(c);
            }
            index = end.unwrap_or(index + c.len_utf8());
        }
        Err(Opaque::Substitution)
    }
}

impl State<'_> {
    /// Starts the next part of the innermost loop or condition.
    fn enter(&mut self, phase: Phase) {
        if let Some(open) = self.structures.last_mut() {
            (open.phase, open.count) = (phase, 0);
        }
    }

    /// Ends the innermost loop or condition.
    fn leave(&mut self) {
        self.structures.pop();
        self.count();
        self.compound_end = true;
    }
}

/// The word that starts at `index`, if it has no quotes or expansions.
fn word(input: &str, index: usize) -> Option<&str> {
    Some(WORD.captures(&input[index..])?.get(1)?.as_str())
}

/// How long the head of a function is. The space before the body is left, since a heredoc can start there.
fn function_head(input: &str) -> Option<usize> {
    let head = FUNCTION.captures(input)?;
    let name = head.get(2).map(|name| name.as_str());
    let is_function = match head.get(1) {
        Some(_) => name.is_some(),
        None => head.get(3).is_some() && !name.is_some_and(|name| NO_FUNCTIONS.contains(&name)),
    };
    let length = head[0].len();
    (is_function && BODY.is_match(&input[length..])).then(|| length - head[4].len())
}
