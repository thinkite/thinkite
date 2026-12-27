//! Finds the commands in a line of shell script, so that each can be approved on its own.

use std::path::{Path, PathBuf};

use nix::unistd::User;

use super::scan::{self, Dialect, Opaque};

/// What a script does, as far as it can be told without running it.
#[derive(Debug, Default, PartialEq)]
pub struct Script {
    pub commands: Vec<Command>,
    /// Folders it changes to, as written.
    pub folders: Vec<PathBuf>,
}

#[derive(Debug, PartialEq)]
pub struct Command {
    pub text: String,
    /// The pattern that approves commands like this one.
    pub pattern: String,
}

/// Programs whose first argument says what they do, as `git status`.
#[rustfmt::skip]
const TWO_WORDS: &[&str] = &[
    "bazel", "brew", "bun", "cargo", "cdk", "cf", "cmake", "composer", "consul", "crictl", "deno", "docker", "eksctl",
    "firebase", "flyctl", "git", "go", "gradle", "helm", "heroku", "hugo", "ip", "kind", "kubectl", "kustomize", "make",
    "mc", "minikube", "mongosh", "mysql", "mvn", "ng", "npm", "npx", "nvm", "nx", "openssl", "pip", "pipenv", "pnpm",
    "poetry", "podman", "psql", "pulumi", "python", "pyenv", "rake", "rbenv", "redis-cli", "rustup", "serverless",
    "skaffold", "sls", "sst", "swift", "systemctl", "terraform", "tmux", "turbo", "ufw", "vault", "vercel", "volta",
    "wp", "yarn",
];
const THREE_WORDS: &[&str] = &["aws", "az", "doctl", "gcloud", "gh", "sfdx"];
#[rustfmt::skip]
const THREE_WORDS_AFTER: &[&str] = &[
    "bun run", "bun x", "cargo add", "cargo run", "consul kv", "deno task", "docker builder", "docker compose",
    "docker container", "docker image", "docker network", "docker volume", "eksctl create", "git config", "git remote",
    "git stash", "ip addr", "ip link", "ip netns", "ip route", "kind create", "kubectl kustomize", "kubectl rollout",
    "mc admin", "npm exec", "npm init", "npm run", "npm view", "openssl req", "openssl x509", "pnpm dlx", "pnpm exec",
    "pnpm run", "podman container", "podman image", "pulumi stack", "terraform workspace", "vault auth", "vault kv",
    "yarn dlx", "yarn run",
];
const CHANGE_FOLDER: &[&str] = &["cd", "chdir", "popd", "pushd", "push-location", "set-location"];

/// Where a script runs.
pub struct Place<'a> {
    pub shell: &'a Path,
    pub folder: &'a Path,
    pub home: &'a Path,
}

pub fn parse(script: &str, place: &Place) -> Result<Script, Opaque> {
    let dialect = match place.shell.file_name().map(|name| name.to_ascii_lowercase()) {
        Some(name) if name == "bash" => Dialect::Bash,
        Some(name) if name == "zsh" => Dialect::Zsh,
        _ => Dialect::Posix,
    };
    let mut found = Script::default();
    for command in scan::scan(script, dialect)? {
        if command.declares {
            continue;
        }
        if let Some(end) = command.redirect_end {
            let space = command.text[end..].chars().next().filter(|c| matches!(c, '\t' | '\n')).unwrap_or(' ');
            let pattern = format!("{}{space}*", &command.text[..end]);
            found.commands.push(Command { text: command.text, pattern });
            continue;
        }
        if let Some(start) = folder_command(&command.raw) {
            let folders = place.folders(&command, start);
            let known = folders.iter().all(Option::is_some) && !folders.is_empty();
            found.folders.extend(folders.into_iter().flatten());
            if known && start == 0 {
                continue;
            }
        }
        let words = &command.raw[..command.before_redirect.unwrap_or(command.raw.len())];
        let pattern = format!("{} *", prefix(words).join(" "));
        found.commands.push(Command { text: command.text, pattern });
    }
    Ok(found)
}

/// Which word is the `cd`, if there is one, perhaps behind `builtin` or `command`.
fn folder_command(words: &[String]) -> Option<usize> {
    let mut position = 0;
    while let Some(wrapper @ ("builtin" | "command")) = words.get(position).map(String::as_str) {
        position += 1;
        while let Some(option) = words.get(position).filter(|word| word.starts_with('-')) {
            position += 1;
            if option == "--" {
                break;
            }
            // `command -v cd` only looks for it.
            if wrapper == "command" && option[1..].trim_start_matches('p').starts_with(['v', 'V']) {
                return None;
            }
        }
    }
    words.get(position).is_some_and(|word| CHANGE_FOLDER.contains(&word.as_str())).then_some(position)
}

impl Place<'_> {
    /// Where the `cd` at `start` goes; nothing for a place that only the shell knows.
    fn folders(&self, command: &scan::Command, start: usize) -> Vec<Option<PathBuf>> {
        if command.raw[start] == "popd" {
            return vec![];
        }
        let mut options = true;
        let mut places = vec![];
        for (word, raw) in command.words.iter().zip(&command.raw).skip(start + 1) {
            let word = is_fixed(raw).then_some(word.as_str());
            match word {
                Some("--") if options => options = false,
                Some("-") => places.push(None),
                Some(word) if options && word.starts_with('-') => {}
                word => places.push(word.and_then(|word| self.folder(word, raw.starts_with('~')))),
            }
        }
        places
    }

    fn folder(&self, word: &str, expands: bool) -> Option<PathBuf> {
        if word.contains('`') {
            return None;
        }
        let Some(rest) = word.strip_prefix('~') else { return Some(word.into()) };
        let (name, inside) = rest.split_once('/').unwrap_or((rest, ""));
        let inside = inside.trim_start_matches('/');
        let under = |folder: &Path| if inside.is_empty() { folder.to_owned() } else { folder.join(inside) };
        match name {
            "" => Some(under(self.home)),
            _ if !expands => Some(word.into()),
            "+" => Some(under(self.folder)),
            // Folders that were visited before.
            _ if name.trim_start_matches(['-', '+']).chars().all(|c| c.is_ascii_digit()) => None,
            _ if !name.contains(|c: char| !c.is_ascii_alphanumeric() && !"._-".contains(c))
                && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') =>
            {
                User::from_name(name).ok()?.map(|user| under(&user.dir))
            }
            _ => Some(word.into()),
        }
    }
}

fn prefix(words: &[String]) -> &[String] {
    let first = words.first().map_or("", String::as_str);
    let two = words.get(1).map(|second| format!("{first} {second}"));
    let count = match () {
        () if two.is_some_and(|two| THREE_WORDS_AFTER.contains(&two.as_str())) => 3,
        () if THREE_WORDS.contains(&first) => 3,
        () if TWO_WORDS.contains(&first) => 2,
        () => 1,
    };
    &words[..count.min(words.len())]
}

/// Whether the shell always reads the same text in this word. File patterns count as text, as long as they cannot
/// lead to a hidden folder such as `..`.
fn is_fixed(raw: &str) -> bool {
    let mut braces: Vec<bool> = vec![];
    let (mut quote, mut escapes, mut globs) = (None, false, false);
    // Of the current part of the path: whether it starts with a dot, and whether it has a pattern.
    let (mut dot, mut pattern) = (None, false);
    let mut rest = raw;
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        let next = rest.chars().next();
        let expands =
            || next.is_some_and(|c| c.is_ascii_alphanumeric() || "_@*#?$!({[-".contains(c)) || rest.starts_with("\\\n");
        let mut text = Some((c, false));
        match (quote, c) {
            (Some('\''), '\'') | (Some('$'), '\'') | (Some('"'), '"') => {
                quote = None;
                text = None;
            }
            (Some('$'), '\\') => {
                escapes = true;
                if globs {
                    return false;
                }
                rest = rest.get(next.map_or(0, char::len_utf8)..).unwrap_or_default();
                text = None;
            }
            (Some('\'' | '$'), _) => {}
            (Some(_), '\\') if next.is_some_and(|next| "$`\"\\\n".contains(next)) => {
                rest = &rest[1..];
                text = next.filter(|next| *next != '\n').map(|next| (next, false));
            }
            (_, '`') => return false,
            (Some(_), '$') if expands() => return false,
            (Some(_), _) => {}
            (None, '\\') => {
                rest = rest.get(next.map_or(0, char::len_utf8)..).unwrap_or_default();
                text = next.filter(|next| *next != '\n').map(|next| (next, false));
            }
            (None, '\'' | '"') => {
                quote = Some(c);
                text = None;
            }
            (None, '$') if matches!(next, Some('\'' | '"')) => {
                quote = if next == Some('"') { next } else { Some('$') };
                rest = &rest[1..];
                text = None;
            }
            (None, '$') if expands() => return false,
            (None, '<' | '>' | '=') if next == Some('(') => return false,
            (None, '{') => braces.push(false),
            (None, '}') if braces.pop() == Some(true) => return false,
            (None, '*' | '?' | '[') => text = Some((c, true)),
            (None, _) => {
                if (c == ',' || c == '.' && next == Some('.'))
                    && let Some(list) = braces.last_mut()
                {
                    *list = true;
                }
            }
        }
        let Some((c, glob)) = text else { continue };
        globs |= glob;
        if escapes && globs {
            return false;
        }
        if c == '/' {
            (dot, pattern) = (None, false);
            continue;
        }
        let dot = *dot.get_or_insert(c == '.');
        pattern |= glob;
        if dot && pattern {
            return false;
        }
    }
    quote.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(shell: &str) -> Place<'_> {
        Place { shell: Path::new(shell), folder: Path::new("/work"), home: Path::new("/home/u") }
    }

    fn read(script: &str) -> (Vec<(String, String)>, Vec<String>) {
        let found = parse(script, &place("sh")).unwrap();
        let commands = found.commands.into_iter().map(|command| (command.text, command.pattern)).collect();
        (commands, found.folders.iter().map(|folder| folder.to_string_lossy().into_owned()).collect())
    }

    /// Each script with its commands and their patterns, as the original finds them.
    #[test]
    fn commands() {
        #[rustfmt::skip]
        let cases: &[(&str, &[(&str, &str)])] = &[
            ("echo hi", &[("echo hi", "echo *")]),
            ("ls -la | grep x && rm -rf /tmp/x; echo done",
             &[("ls -la", "ls *"), ("grep x", "grep *"), ("rm -rf /tmp/x", "rm *"), ("echo done", "echo *")]),
            ("X=1 rm -rf a", &[("X=1 rm -rf a", "rm *")]),
            ("X=1", &[]),
            ("export A=1 B=$(whoami)", &[("whoami", "whoami *")]),
            ("echo no > no.txt", &[("echo no > no.txt", "echo *")]),
            ("a | b > f 2>&1", &[("a", "a *"), ("b > f 2>&1", "b *")]),
            ("{ a; b; } > f", &[("a", "a *"), ("b", "b *"), ("> f", "> *")]),
            ("git remote add x y", &[("git remote add x y", "git remote add *")]),
            ("aws s3 ls", &[("aws s3 ls", "aws s3 ls *")]),
            ("python x.py", &[("python x.py", "python x.py *")]),
            ("for f in *.txt; do cat $f; done", &[("cat $f", "cat *")]),
            ("while read l; do echo $l; done < in.txt",
             &[("read l", "read *"), ("echo $l", "echo *"), ("< in.txt", "< *")]),
            ("echo $(rm -rf x)", &[("echo $(rm -rf x)", "echo *"), ("rm -rf x", "rm *")]),
            ("echo `rm y`", &[("echo `rm y`", "echo *"), ("rm y", "rm *")]),
            ("cat <<EOF\nhi $(rm z)\nEOF", &[("cat <<EOF\nhi $(rm z)\nEOF", "cat *"), ("rm z", "rm *")]),
            ("cat <<'EOF' > out\nhi\nEOF", &[("cat <<'EOF' > out\nhi\nEOF", "cat *")]),
            ("f() { rm q; }; f", &[("rm q", "rm *"), ("f", "f *")]),
            ("sudo rm x", &[("sudo rm x", "sudo *")]),
            ("[[ -f a ]] && echo b", &[("echo b", "echo *")]),
            ("! ls", &[("ls", "ls *")]),
            ("echo hi # comment", &[("echo hi", "echo *")]),
            ("> f", &[("> f", "> *")]),
            ("diff <(ls a) <(ls b)",
             &[("diff <(ls a) <(ls b)", "diff *"), ("ls a", "ls *"), ("ls b", "ls *")]),
            ("case $x in a) rm a;; esac", &[("rm a", "rm *")]),
            ("\"rm\" x", &[("\"rm\" x", "\"rm\" *")]),
            ("echo ${X:-$(rm k)}", &[("echo ${X:-$(rm k)}", "echo *"), ("rm k", "rm *")]),
            ("a=$(ls)", &[("ls", "ls *")]),
            ("cat <<< hi", &[("cat <<< hi", "cat *")]),
            ("$(echo rm) x", &[("$(echo rm) x", "$(echo rm) *"), ("echo rm", "echo *")]),
            ("a\nb", &[("a", "a *"), ("b", "b *")]),
            ("exit 5", &[("exit 5", "exit *")]),
            ("", &[]),
        ];
        for (script, wanted) in cases {
            let wanted: Vec<_> = wanted.iter().map(|(text, save)| ((*text).to_owned(), (*save).to_owned())).collect();
            assert_eq!(read(script).0, wanted, "{script}");
        }
    }

    #[test]
    fn folders() {
        for (script, commands, folders) in [
            ("(cd sub && ls)", 1, vec!["sub"]),
            ("cd ~/x", 0, vec!["/home/u/x"]),
            ("cd 'a b'; ls", 1, vec!["a b"]),
            ("cd $HOME", 1, vec![]),
            ("cd -", 1, vec![]),
            ("cd", 1, vec![]),
            ("cd -P sub", 0, vec!["sub"]),
            ("popd", 1, vec![]),
            ("builtin cd a", 1, vec!["a"]),
        ] {
            let found = read(script);
            assert_eq!(
                (found.0.len(), found.1),
                (commands, folders.into_iter().map(str::to_owned).collect()),
                "{script}"
            );
        }
    }

    /// Scripts from the tests of the original and changed ones, with what the original finds in them.
    #[test]
    fn same_as_the_original() {
        for line in include_str!("scan/cases.jsonl").lines() {
            let (script, dialect, wanted): (String, String, serde_json::Value) = serde_json::from_str(line).unwrap();
            let found = match parse(&script, &place(&dialect)) {
                Ok(found) => serde_json::json!({
                    "commands": found.commands.iter().map(|c| [&c.text, &c.pattern]).collect::<Vec<_>>(),
                    "folders": found.folders,
                }),
                Err(reason) => reason.to_string().into(),
            };
            assert_eq!(found, wanted, "{dialect}: {script}");
        }
    }

    #[test]
    fn opaque() {
        let read = |script| parse(script, &place("sh")).unwrap_err();
        assert_eq!(read("echo 'open"), Opaque::Quote);
        assert_eq!(read("ls &&"), Opaque::Structure);
        assert_eq!(read("alias a='rm x'"), Opaque::Dynamic);
    }

    /// A command can be as deep as the model likes, but the stack of a thread is not.
    #[test]
    fn nothing_is_too_deep() {
        let pieces = [
            "$a[",
            "\"$a[",
            "${a[",
            "${a:-",
            "\"${a:-",
            "$(",
            "\"$(",
            "`",
            "(",
            "((",
            "$((",
            "$[",
            "a[",
            "a=(",
            "{ ",
            "<(",
            "[[ (",
            "if ",
            "while ",
            "case x in (a) ",
            "! ",
            "f() { ",
            "$((a[",
            "$(( \"",
            "$(( ' \"",
            "$(( \" '",
            "((\"$((",
            "${(e)a[",
            "\"${a[\"",
            "a[$b[",
            "${a/",
            "<<$(",
            "eval $(",
            "time ",
            "$'",
            "$\"",
        ];
        let scan_all = move || {
            for piece in pieces {
                let deep = piece.repeat((16 << 10) / piece.len());
                for start in ["", "echo ", "echo \""] {
                    let script = format!("{start}{deep}");
                    for dialect in [Dialect::Posix, Dialect::Bash, Dialect::Zsh] {
                        let _ = scan::scan(&script, dialect);
                    }
                }
            }
        };
        std::thread::Builder::new().stack_size(2 << 20).spawn(scan_all).unwrap().join().unwrap();
    }
}
