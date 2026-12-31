# How Thinkite's server is built

## How it was made

1. **Cut the original down first**, still in TypeScript: from 214 endpoints to 108. What is not needed does not have to be rewritten.
2. **Record what it does**: scenarios with their replies, events, model input and database rows, 96 by now.
3. **Rewrite it in Rust piece by piece**, until every recording gave the same result.
4. **Compare with the released opencode as well**, because the copy that was cut down could be wrong too: 73 more checks.
5. **Look for what recordings cannot show**: random clicks, crashes, and stops at the worst moment.

[`conformance/`](conformance) has all of these tests. Most of the code was written by Claude.

## Code

| Place | What it does |
|---|---|
| `main.rs`, `paths.rs` | start and stop, folders |
| `service.rs`, `claim.rs` | tells clients where the server is, and stops it; sees to it that a database has one server |
| `errand.rs` | `thinkite run` |
| `hosting.rs` | the web pages and APIs that the agent shows to the user, which it names with the tool `server` |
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
| `model/` | the model catalog: `catalog.bin` is what models.dev offered when it was packed, `feed.rs` fetches newer ones, `lists.rs` asks addresses for their models, `custom.rs` adds a provider by its address, `package.rs` opens a provider with the SDK |
| `account/` | API keys and logins, and which methods a provider has: `login.rs` waits for the browser, `chatgpt.rs` is the sign-in with a ChatGPT plan |
| `agent/` | agents from the settings and from Markdown files |
| `vcs.rs`, `find.rs`, `folder.rs` | what git knows about a folder; finds files by parts of their names; lets the user look for a folder |
| `page.rs`, `websearch.rs` | web pages as Markdown; search services, and which one is used |
| `remote/` | the account that this computer is in, and the user's other devices that come in over iroh: `account.rs` signs in and out, `browser.rs` signs in with Google or Apple, `service.rs` asks the account service, `credential.rs` checks what devices show, `gate.rs` knows who is in, `calls.rs` talks to them, `tunnels.rs` carries requests and connections to ports; `dial.rs` is the other direction, and reaches the user's other computers; `command.rs` is `thinkite login`, `logout`, `status` and `devices` |
| `computer.rs` | what other devices call this computer, and what they draw it as |
| `autostart.rs` | starts the server together with a Linux computer |
| `upgrade.rs` | `thinkite upgrade`: finds the newest release and lets the `install.sh` of that release put it in the place of this program |
| `changes.rs` | tells when git may say something new about a folder |
| `mcp/` | tool servers: `server.rs` keeps one alive, `client.rs` talks to it, `login.rs` is OAuth, `command.rs` is `thinkite mcp`, `socket.rs` takes tools that a client of ours offers |
| `terminal/` | terminals beside a session; `screen.rs` follows what they show, for whoever comes later |
| `tool/` | one file for each tool ([`TOOLS.md`](TOOLS.md) says where they come from); `Tool` is the trait, and `mod.rs` checks the input, the rules and the size of the output; `check.rs` compares the input with the schema, `repair.rs` mends what is nearly right |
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

## One server for a database

The server locks a file beside the database for as long as it lives (`claim.rs`). Then it writes its address, version and password to
`~/.local/state/thinkite/service.json`, where clients and `thinkite stop` look (`service.rs`). The entry goes last.
`thinkite run` has another lock, which many can hold. If somebody does while a server starts, the server does not go on with work that was cut
off, because it cannot tell it from the work of that run.

`bun conformance/service.ts` tests all of this in folders of its own.

## The account

A computer has one sign-in, and the server keeps it. The app and the command line both ask the server, so whoever signs in or out with one
of them has done so with the other.

`thinkite login` works without the app. The computer asks the account service for a code and signs with its key. Somebody signs in on a
web page of the service, sees the name of the computer, and allows it. The computer then learns which account that was. The
app has the user sign in with their email address instead. That makes a session, with which the server names this computer to the service,
and which it ends at once.

So no session stays here. The server signs what it asks the account service with the key of this computer (`service.rs`), and the
service knows which account that key belongs to. With it the server can read and change the lists of devices and computers. It gets no
credentials to reach other computers with: those take a session, and only phones have one.

## Other devices

Exactly while this computer is in an account, the account's devices can reach it. There is no switch: to end it, the user signs out. The
server then listens over iroh, which finds a way between two computers and encrypts it; relays help where there is none, and cannot read
along. `remote.json` in the data folder holds the key of this computer, and only the user may read it.

A device shows a credential that the account service signed: for this device, this computer and this account, and only for some minutes.
The server checks it without asking the service, and closes every connection of the device when it runs out. Whoever is in can do all that
the app on this computer can, and reach every port of `localhost`. The server goes on listening when the app is closed.

**Whoever is signed in to the account can control its computers.** Nothing else is asked, so the account is as safe as the user's inbox, and
the account service has to be trusted: it could let itself in. It tells the other devices of each new sign-in,
and any of them can take a device out. A phone that was taken out gets no new credentials, so after ten minutes at the latest its
connections close. A computer hears it when it asks, every half an hour.

API keys belong to the computer that has them, and the account service never sees one. Another device can add, replace and remove
providers here, but the server gives no stored key out.

`bun conformance/remote.ts` plays the device with the library that the phone uses, without leaving the computer. It does not test relays.

## Compare with the reference

```bash
cargo build && bun conformance/run.ts --prefix THINKITE --server "$PWD/target/debug/thinkite serve --port {port}"
```

All 96 scenarios give the same result. So do all 73 comparisons with the released opencode:

```bash
bun conformance/official.ts "$PWD/target/debug/thinkite serve --port {port}" THINKITE
```

Tests give the server folders of its own with the `XDG_*` variables, `THINKITE_CONFIG_DIR` and `THINKITE_DB`. The user name is `opencode`.

`conformance/random.ts` and `conformance/races.ts` click at random and at the same moment, also with crashes in between. `conformance/order.ts` holds the server at the worst moment, to see what happens then.

## How much code

Lines of the server without tests, comments and blank lines:

| | Server | Model SDK |
|---|---|---|
| opencode 2.6.7 | 143,000 | 32,000 |
| The trimmed copy it was recorded with | 116,000 | 32,000 |
| thinkite | 30,000 | the official Rust one, as a crate |

This does not say that Rust takes less code. thinkite does less: it has no plugins, no logins in the browser, and not everything that
opencode does for single providers. The trimmed copy lost only what was easy to take out, and still has code that never runs. Both use
other libraries that are not counted. Counted for opencode: `core`, `server`, `protocol`, `schema`, `codemode`, `util` and `plugin`.

## Crates

In use: `axum`, `tower-http` (compression), `tokio`, `serde`, `rusqlite` with `tokio-rusqlite`, `notify-debouncer-mini`,
`jsonc-parser` (edits settings and keeps comments), `etcetera` (folders), `petname`, `thiserror`, `tracing`, `clap`,
`opencode-ai` (models), `ignore`, `globset`, `grep-searcher` and `grep-regex` (parts of ripgrep), `similar` (patches),
`strsim` (names that look alike), `nucleo-matcher` (finds files), `htmd` (web pages), `rmcp` (tool servers and their
logins), `flate2`, `nix` (stops whole process groups), `image` (makes pictures smaller), `serde-saphyr` (the head of Markdown files), `walkdir`.

`iroh` connects other devices, with `hyper` for the requests that come that way.

`psychoscript` runs the scripts of Code Mode. It is the engine that opencode uses, in its own Rust version. A script
reaches nothing but what the server hands to it. `icu_segmenter` splits languages without spaces into words.

Written by hand, because nothing ready fits: the reader of shell scripts (it follows the one of opencode, because the rules of what
needs a permission depend on it), the search services, the exact wording of input errors, the rules for other
web sites together with the CORS headers, and the IDs that sort by time.

## Release

Push a tag such as `v0.1.0`. It has to name the version in `Cargo.toml`.
