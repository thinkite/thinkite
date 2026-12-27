# How oc-slim is built

## How it was made

1. **Cut the original down first**, still in TypeScript: from 214 endpoints to 108. What is not needed does not have to be rewritten.
2. **Record what it does**: scenarios with their replies, events, model input and database rows, 94 by now.
3. **Rewrite it in Rust piece by piece**, until every recording gave the same result.
4. **Compare with the released opencode as well**, because the copy that was cut down could be wrong too: 94 more checks.
5. **Look for what recordings cannot show**: random clicks, crashes, and stops at the worst moment.

[`conformance/`](conformance) has all of these tests. Most of the code was written by Claude.

## Code

| Place | What it does |
|---|---|
| `main.rs`, `paths.rs` | start and stop, folders |
| `launch.rs` | opens the interface with the server in the background, and stops it |
| `service.rs` | tells clients where the server is, and takes the place of opencode |
| `http/` | login, other web sites, one thin function per endpoint |
| `input.rs` | reads bodies and queries into structs and says what does not fit and where |
| `config/` | finds, reads, watches and edits settings files |
| `lists.rs`, `watch.rs` | tells clients when the agents, commands or skills of a folder change; watches folders |
| `project.rs`, `git.rs` | which project a folder belongs to |
| `db/`, `event.rs` | the database, and the events that go out once a change is stored |
| `session/` | sessions and their messages; `change.rs` is the only place that writes them |
| `run/` | the work on a session: `turns.rs` decides who works when, `mod.rs` does the work, `step.rs` asks the model once, `request.rs` says what, `instructions.rs` keeps the system prompt; then one file for each thing that can be done with a session: `send`, `slash` (commands), `rewind`, `turn_diff`, `fork`, `relocate`, `generate`, `title`, `background`, `subagent` |
| `run/limits.rs`, `run/sight.rs` | how many pictures and other files a provider takes, and what is left out |
| `run/guides.rs`, `switches.rs` | instructions from files and web pages; environment variables and flags |
| `run/compaction.rs`, `run/ahead.rs` | sums up a conversation that gets too long, and does so before it is needed; `estimate.rs` guesses sizes |
| `attachment.rs`, `media.rs` | files that come along with a message; large pictures are made smaller |
| `skill/`, `command.rs`, `markdown.rs` | skills and commands from the user's folders |
| `job.rs`, `lock.rs` | what runs in the background; locks by name |
| `pause.rs` | places where tests can hold the server; not in releases |
| `model/` | the model catalog: `catalog.bin` is what models.dev offered when it was packed, `feed.rs` fetches newer ones, `workspace.rs` asks OpenCode what its key opens (such as OpenCode Go), `package.rs` opens a provider with the SDK |
| `account/` | API keys and logins, and which methods a provider has |
| `agent/` | agents from the settings and from Markdown files |
| `vcs.rs`, `find.rs` | what git knows about a folder; finds files by parts of their names |
| `page.rs`, `websearch.rs` | web pages as Markdown; search services, and which one is used |
| `mcp/` | tool servers: `server.rs` keeps one alive, `client.rs` talks to it, `login.rs` is OAuth, `socket.rs` takes tools that a client of ours offers |
| `terminal/` | terminals beside a session: `daemon.rs` runs and asks `opencode-pty` |
| `tool/` | one file for each tool; `Tool` is the trait, and `mod.rs` checks the input, the rules and the size of the output; `check.rs` compares the input with the schema, `repair.rs` mends what is nearly right |
| `script/`, `tool/execute.rs` | Code Mode: scripts that use many tools at once. `mod.rs` is the world a script sees, `catalog.rs` and `words.rs` find tools, `signature.rs` writes schemas as TypeScript, `fetch.rs` is its `fetch`, `book.rs` keeps the list of calls that clients show |
| `permission.rs`, `form.rs` | what the user is asked |
| `shell/` | runs commands; `parse.rs` and `scan/` find out what a script would do |
| `snapshot.rs` | remembers the files before and after each step in a git folder of its own |

At most one task works on a session. It holds a cancellation token, and everything it starts is a future it polls, so
stopping it drops all of that. The column `doorbell` says that a session has something to do. It is written together with
the message, so a crash cannot lose it, and once it is stored somebody looks at the session by itself. Only `run/turns.rs` touches it: the
execution on duty may take it until it is stopped, and a stop silences it in the same transaction.

A change of a session is one `Change`. `record` numbers it, stores it and announces it in one transaction, so clients
never hear of something that is not stored.

## In the place of opencode

opencode's server writes its address, version and password to `~/.local/state/opencode/service.json`, and
its clients look there. `service.rs` ends the server named in that file and puts its own entry in,
and a second one in `~/.local/state/oc-slim`, by which `oc-slim stop` knows it. If another server does
the same to us, we stop.
`session/stored.rs` reads messages that older versions of opencode stored in other shapes, and never rewrites them.

`bun conformance/takeover.ts` tests all of this with the installed opencode in folders of its own, and
`bun conformance/launch.ts` tests how it opens and stops.

## Compare with the reference

```bash
cargo build && bun conformance/run.ts --prefix OC_SLIM --server "$PWD/target/debug/oc-slim serve --own --port {port} --resume"
```

All 94 scenarios give the same result. So do all 94 comparisons with the released opencode:

```bash
bun conformance/official.ts "$PWD/target/debug/oc-slim serve --own --port {port} --resume" OC_SLIM
```

`oc-slim serve --own` is for such tests. The server then stays away from opencode: its settings are in `~/.config/oc-slim` (or `OC_SLIM_CONFIG_DIR`),
its database is `~/.local/share/oc-slim/oc-slim.db` (or `OC_SLIM_DB`), it listens on port 4096, and it prints a random password unless
`OC_SLIM_SERVER_PASSWORD` is set. The user name is `opencode`.

`conformance/random.ts` and `conformance/races.ts` click at random and at the same moment, also with crashes in between. `conformance/order.ts` holds the server at the worst moment, to see what happens then.

## How much code

Lines of the server without tests, comments and blank lines:

| | Server | Model SDK |
|---|---|---|
| opencode 2.6.7 | 143,000 | 32,000 |
| The trimmed copy it was recorded with | 116,000 | 32,000 |
| oc-slim | 31,000 | the official Rust one, as a crate |

This does not say that Rust takes less code. oc-slim does less: it has no plugins, no logins in the browser, and not everything that
opencode does for single providers. The trimmed copy lost only what was easy to take out, and still has code that never runs. Both use
other libraries that are not counted. Counted for opencode: `core`, `server`, `protocol`, `schema`, `codemode`, `util` and `plugin`.

## Crates

In use: `axum`, `tower-http` (compression), `tokio`, `serde`, `rusqlite` with `tokio-rusqlite`, `notify-debouncer-mini`,
`jsonc-parser` (edits settings and keeps comments), `etcetera` (folders), `petname`, `thiserror`, `tracing`, `clap`,
`opencode-ai` (models), `ignore`, `globset`, `grep-searcher` and `grep-regex` (parts of ripgrep), `similar` (patches),
`strsim` (names that look alike), `nucleo-matcher` (finds files), `htmd` (web pages), `rmcp` (tool servers and their
logins), `flate2`, `nix` (stops whole process groups), `image` (makes pictures smaller), `serde-saphyr` (the head of Markdown files), `walkdir`.

`psychoscript` runs the scripts of Code Mode. It is the engine that opencode uses, in its own Rust version. A script
reaches nothing but what the server hands to it. `icu_segmenter` splits languages without spaces into words.

Written by hand, because nothing ready fits: the reader of shell scripts (it follows the one of opencode, because the rules of what
needs a permission depend on it), the search services, the exact wording of input errors, the rules for other
web sites together with the CORS headers, and the IDs that sort by time.

## Release

Push a tag such as `v0.1.0`. It has to name the version in `Cargo.toml`.
