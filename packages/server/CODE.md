# How Thinkite's server is built

## How it was made

1. **Cut the original down first**, still in TypeScript: from 214 endpoints to 108. What is not needed does not have to be rewritten.
2. **Record what it does**: scenarios with their replies, events, model input and database rows, 94 by now.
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
| `account/` | API keys and logins, and which methods a provider has |
| `agent/` | agents from the settings and from Markdown files |
| `vcs.rs`, `find.rs` | what git knows about a folder; finds files by parts of their names |
| `page.rs`, `websearch.rs` | web pages as Markdown; search services, and which one is used |
| `remote/` | lets the user's other devices in over iroh: `credential.rs` checks what they show, `gate.rs` knows who is in and asks the account once about a device that it does not know, `switch.rs` turns it on and off and compares that with the list of the account, `calls.rs` talks to them, `tunnels.rs` carries requests and connections to ports; `command.rs` is `thinkite login`, `logout`, `status`, `devices` and `approve` |
| `sharing/` | the account that this computer is in, and the API keys that all its devices share: `login.rs` signs in and out, `mod.rs` keeps up with the others, `join.rs` lets new ones in, `secrets.rs` is what they share, `service.rs` asks the account service |
| [`circle/`](circle) | a crate of its own, because phones use it too: the encryption for that. `circle/phone` is how the phone app calls it, with JSON in and out |
| `computer.rs` | what other devices call this computer, and what they draw it as |
| `autostart.rs` | starts the server together with a Linux computer |
| `changes.rs` | tells when git may say something new about a folder |
| `mcp/` | tool servers: `server.rs` keeps one alive, `client.rs` talks to it, `login.rs` is OAuth, `command.rs` is `thinkite mcp`, `socket.rs` takes tools that a client of ours offers |
| `terminal/` | terminals beside a session; `screen.rs` follows what they show, for whoever comes later |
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

Off until the app or `thinkite login` turns it on (`PUT /api/experimental/remote`). It is on exactly while the account service has this
computer on the list of those that can be reached. The server looks every half hour, and when the app asks for it.

Signing out turns it off and takes the computer off the list. `remote.json` remembers that it was on, and for which account, so it is on
again when the user signs in to the same one.

While it is on, the server listens over iroh, which finds a way between two computers and encrypts it; relays help where there is none, and
cannot read along. `remote.json` in the data folder holds the key of this
computer and the account, and only the user may read it.

A device shows a credential that the account service signed: for this device, this computer and this account, and only for some minutes.
The server checks it without asking the service, and closes every connection of the device when it runs out. Whoever is in can do all that
the app on this computer can, and reach every port of `localhost`. The server goes on listening when the app is closed.

The credential is not enough: the server also has to find the device in the list of those that share the keys of the account (below).
So the account service alone cannot let anybody in. Until another device has let this computer in, it has no such list, and remote
control stays off. If the user has turned it on by then, it goes on by itself.

`bun conformance/remote.ts` plays the device with the library that the phone uses, without leaving the computer. It does not test relays.

## The same keys on all devices

The devices of an account share one box with the API keys and the list of devices. The account service stores it, but cannot open it:
the key of the box is only on the devices. `circle.json` in the data folder has it, and only the user may read that file.

**A new device** shows a code of six digits, and the user types it on any device that is in. From the code both make a common secret with
SPAKE2, and with it the old device sends the key of the box. The service passes the messages on. The service can neither read them nor
try codes at home: each guess costs one of three answers, and then the code is void. The first device of an
account needs no code. It makes the box.

**A phone** is a device like the others: it can let new ones in and take devices out. It keeps the key of the box, but no API keys.

`thinkite login` asks in the same way once the web page has let the computer into the account. The page shows the code, so that nobody has
to go back to the terminal. It gets it from the part of the link behind the `#`, which browsers do not send. So the code is in no
database and no log. But whoever can change the page can read it, and with it get the keys of those who add a computer at that time.

**What goes into the account** is the user's choice. Each time a computer signs in, it lists what it has that the account does not have, or
not the same (`Own::offers`), and the user ticks what goes in. A provider that was added by its address goes in whole: name, address, kind of
API, models and key. Its settings are built anew on each device, so nothing in them can read a variable or a file there. What the user
leaves out goes on working on this computer only. An address on this computer itself is not ticked, because no other device finds it.
Logins of tool servers and keys in environment variables always stay.

**While a device is in**, what the account has for a provider counts, and the device's own is left alone until it signs out: the address and
the key always come from the same side, so that a key is never sent to another address. If somebody removes a provider from the account,
the own one does not come back before that either (`put_aside`). There is one key for each provider.

**Changing a key** needs the account service, so that no change is known to one device only. Using the keys does not.

**Signing out** removes the box, but not its key, so coming back takes no code. **Taking a device out** makes a new key for the
box, which each of the others gets in a letter that only it can open. The letter may come from a device that the reader has yet to hear of: one that
was let in and took another one out before the reader looked again. So whoever lets a device in signs that (`voucher`), and the service passes it on
with the letter. A signature counts only from a device that the reader knows, and not if the key has changed since, because then the new device may be
one that was taken out. If none counts, the computer shows a code, like a new device. What the device has seen it may have kept, so the user should
replace those keys at their providers.

**When no device is left** that can open the box, one can start over with a new box. All others are signed out, so that a lost one does
not go on with the keys of the account. This takes a code from the user's email, which is good for nothing else.

**A device that is only signed in** can ask to be let in, leave, or start over. To do more, even to see the other devices, it
has to show the service a pass, which follows from the key of the box. The service keeps a hash of it. This matters because a computer gets into
an account with a click on a page, and somebody else may have sent the link.

Whoever controls the service can still hold things back or delete them, and sign devices out. They can also start over in the user's name, which
gives them an empty box. Together with a device that was taken out, they can fool one that has yet to hear of that, and get into it. Nothing here helps against a device that was let in and then broken into. Nobody has audited this, nor the `spake2` crate.

`circle.e2e.test.ts` in [`packages/account`](../account) tests it with several servers and a service that cheats, `login.e2e.test.ts`
the sign-in, and `phone.e2e.test.ts` in [`packages/app`](../app) the phone's side. That one needs `CIRCLE_LINES`, the path of the example `lines` of `circle-phone`.

## Compare with the reference

```bash
cargo build && bun conformance/run.ts --prefix THINKITE --server "$PWD/target/debug/thinkite serve --port {port}"
```

All 94 scenarios give the same result. So do all 73 comparisons with the released opencode:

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

`iroh` connects other devices, with `hyper` for the requests that come that way. `circle/` uses `spake2`, `aes-gcm`, `hkdf` and `curve25519-dalek`.

`psychoscript` runs the scripts of Code Mode. It is the engine that opencode uses, in its own Rust version. A script
reaches nothing but what the server hands to it. `icu_segmenter` splits languages without spaces into words.

Written by hand, because nothing ready fits: the reader of shell scripts (it follows the one of opencode, because the rules of what
needs a permission depend on it), the search services, the exact wording of input errors, the rules for other
web sites together with the CORS headers, and the IDs that sort by time.

## Release

Push a tag such as `v0.1.0`. It has to name the version in `Cargo.toml`.
