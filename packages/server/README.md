# Thinkite's server

**A small agent server in Rust: the server of [opencode](https://opencode.ai), rewritten, with about a seventh of the memory.**

It has the HTTP interface, tools and behaviour of opencode's server, but settings, accounts and sessions of its own. It has no interface to
look at: other programs talk to it, and `thinkite run` gives it one task on the command line.

**It is not complete.** Everyday work is there: sessions, tools, permissions, subagents, skills, tool servers (MCP). Plugins, logins with
a subscription, automations and some more are missing. See [what to know](#what-to-know) and
[what is different](#different-from-opencode-on-purpose).

| | Thinkite | opencode 2.6.7 | [jcode](https://github.com/1jehuang/jcode) 1.11.7 | [Crush](https://github.com/charmbracelet/crush) 1.2.1 | [pi](https://github.com/earendil-works/pi) 1.11.0 |
|---|---|---|---|---|---|
| 1 session, short tasks | **39 MB** | 294 MB | 68 MB | 91 MB | 91 MB |
| 5 sessions, short tasks | **44 MB** | 352 MB | 74 MB | 92 MB | 298 MB |
| the same, 30 seconds later | **43 MB** | 296 MB | 50 MB | 92 MB | 288 MB |
| 10 sessions, short tasks | **49 MB** | 406 MB | 78 MB | 94 MB | 556 MB |
| 5 sessions, long conversations | 76 MB | 474 MB | **73 MB** | 108 MB | 376 MB |
| the same, 30 seconds later | **58 MB** | 330 MB | 70 MB | 92 MB | 363 MB |
| Start | **0.05 s** | 0.91 s | 0.08 s | 0.08 s | 0.66 s |

Memory of the servers (this one is 0.1.0), without an interface, on Linux x64 with 2 cores (medians). pi has no server, so each session is a process. A script played the model, so that all had the same to do: five turns,
or thirty with files to read. With a real model (DeepSeek V4.1 Flash, one run each) it was 43 MB, and 322 MB for opencode. Part of the
difference is that [thinkite does less](#different-from-opencode-on-purpose). Try it yourself: [`conformance/memory.py`](conformance).

## Before you start

- This is an experiment, and little used so far. A mistake in it can damage or lose sessions. It makes no backup.
- Models need an API key. Subscription logins, such as ChatGPT or GitHub Copilot, and plugins do not work.
- As with opencode, the agent changes files and runs commands on your computer.
- It is not made or supported by the people of opencode.
- Most of the code was written by Claude. It is [compared with opencode](#how-it-is-compared-with-opencode) in many tests, but they cannot
  find everything.

## Install

It is part of the Thinkite app for the Mac. To have it alone, on macOS or Linux, build it with Rust: `cargo install --path packages/server --locked` in
a copy of this repository.

## Use

| Command | What it does |
|---|---|
| `thinkite serve` | runs the server until Ctrl+C, on `127.0.0.1:4096` unless `--hostname` and `--port` say otherwise. It goes on with whatever the last one was cut off from |
| `thinkite start` | makes sure that a server runs in the background, for programs that need one. There is one for each user, the newest: a newer program replaces an older server and goes on with its work, and an older program uses a newer server. After `thinkite login` on Linux it is systemd that starts it, also after a crash |
| `thinkite stop` | stops it, however it was started |
| `thinkite upgrade` | puts the newest release in the place of this program. A running server goes on with it. A trial version such as 0.7.0-alpha.1 also finds newer trials |
| `thinkite run "What does this project do?"` | gives the agent one task and prints what it does, without a server |
| `thinkite login` | puts this computer into your Thinkite account, so that your other devices can reach it. It shows a link to open on any device, where you sign in (or sign up) with your email address and allow it. On Linux with systemd, the server also starts together with the computer |
| `thinkite logout` | takes it out again. The app on this computer uses the same sign-in, so it is signed out too |
| `thinkite devices` | shows the devices that are signed in to your account |
| `thinkite status` | tells whether the server runs, which account this computer is in, and whether your devices can reach it |
| `thinkite mcp list` | shows the MCP servers of the current folder and whether they work. |
| `thinkite mcp auth [name]` | signs in to one of them with the browser, and `thinkite mcp logout <name>` forgets it |

There is one server for a database. While it runs, `~/.local/state/thinkite/service.json` says where it listens, which version it is,
and what its password is; only you can read that file. The user name is `opencode`. The password is a new one each time, and is
printed at the start, unless `THINKITE_SERVER_PASSWORD` is set.

With `thinkite run`, nobody is there to answer, so whatever needs permission is refused. `--auto` allows it instead, except what your
settings deny. It works beside a server, but not on a session that the server is working on. If one is at work while a server starts,
the server leaves what was cut off to its next start.

Settings are in `~/.config/thinkite/thinkite.json`, in the format of opencode 2, and in the `.thinkite` folders and
`thinkite.json` files of a project. Files with the names of opencode are not read. The agent knows how to change them
([`src/skill/thinkite.md`](src/skill/thinkite.md)). Sessions and accounts are in
`~/.local/share/thinkite/thinkite.db`.

## What to know

- It has been used on macOS with an Apple chip. On Linux (x64) it was installed and did the work of the table above, but nobody
  has used it there day by day. Builds for other computers have not been tried.
- It does not touch the database of opencode, and refuses to work with it. A session can be brought over with
  `/api/experimental/session/import`.
- Some tools of opencode are missing, among them making pictures and videos, `classify`, automations and worktrees.
  [`TOOLS.md`](TOOLS.md) lists them all, and says where those that are there come from. The skill for the browser is missing too.

These variables work like those of opencode that begin with `OPENCODE_`: `THINKITE_CONFIG`,
`_CONFIG_CONTENT`, `_DISABLE_PROJECT_CONFIG`, `_DISABLE_CLAUDE_CODE`, `_DISABLE_CLAUDE_CODE_PROMPT`, `_DISABLE_CLAUDE_CODE_SKILLS`,
and `_FLAGS`, of which only `project_overlay` does something. The others:

| Variable | Meaning |
|---|---|
| `THINKITE_CONFIG_DIR` | another folder for the settings |
| `THINKITE_DB` | another database |
| `THINKITE_SERVER_PASSWORD` | the password of the server |
| `THINKITE_COMPUTER_NAME` | what your other devices call this computer |
| `THINKITE_ACCOUNT_URL` | another account service |
| `THINKITE_ACCOUNT_KEYS` | its public keys, for remote control |
| `THINKITE_LOG` | what to log, for example `debug` |
| `THINKITE_DISABLE_MODELS_FETCH` | keeps the model catalog that was built in instead of asking models.dev for a newer one |

## How it is compared with opencode

The aim is that it behaves the same, apart from [what is different on purpose](#different-from-opencode-on-purpose). These tests look
for differences. They do not prove that there are none, so please report what you find.

94 scenarios were recorded with a trimmed copy of the original server, and have to give the same replies, events, model input and
database rows here. 73 more were recorded with the released opencode 2.6.7, for what the copy says nothing about: single
models, settings, and what goes wrong. Other tests click at random and at the same moment, and stop the server in between. How to run
them is in [`conformance/`](conformance), and how the program is built in [`CODE.md`](CODE.md).

## Different from opencode on purpose

- The model is told that it runs in Thinkite, and so are commands (`THINKITE`, `THINKITE_SESSION_ID`, `THINKITE_TERMINAL`, `AI_AGENT`)
  and providers that ask which program it is. The tools for models, for other sessions and for the resources of tool servers are
  called `harness_…`. What the settings are called inside of a file is as in opencode.
- Instead of the skills about opencode itself (`opencode` and `report`) there is one about the settings here, `thinkite`.
- Settings in the format of opencode 1 are not read, except `small_model`.
- Settings managed by a company (system folder, macOS profiles, Windows policies) are not read.
- Eleven providers are known by name: OpenCode Go, Anthropic, OpenAI, Google, DeepSeek, Moonshot AI and Z.AI (both also with their
  addresses in China), OpenRouter and Vercel AI Gateway. Any other that speaks like OpenAI, Anthropic or Google can be added by its
  address. Clouds with logins of their own (Bedrock, Vertex, Azure) cannot be used, nor OpenCode workspaces.
- `x-opencode-session` is only sent to OpenCode; other providers get `X-Session-Id` and `x-session-affinity`.
- A provider with `discovery` in its settings gets the models its address lists, read from any of the usual formats, but prices are
  not taken from the list, and `litellm` is read like `openai`. What the list leaves out comes from models.dev, where more providers
  are looked at than in opencode.
- A session's folder given as a relative path is taken as is; opencode fails with status 500.
- Event feeds are not compressed.
- Pictures and other attachments always stay in the message; opencode can keep them in files of their own. A conversation that names
  such a file cannot be imported, nor one with messages in the form of older versions of opencode, or with a summary that only the
  model of its provider understands.
- Providers that offer to sum up a conversation themselves are not asked to; the model always writes the summary.
- A session that is being deleted refuses new messages. In opencode they start a new turn, which the deletion waits for.
- Logins with a subscription or a browser are not there: ChatGPT, GitHub Copilot, xAI, GitLab, DigitalOcean, Google AI
  plan, Poe, the OpenCode account. API keys work.
- Servers for models on this computer or in a company (Ollama, LM Studio, vLLM, LiteLLM and others) are not found by
  themselves. They can be written into the settings.
- Tool servers cannot be told who the user is (`identity` in the settings).
- OpenAI is asked with one HTTP request after another; opencode keeps a WebSocket open.
- Models that the Rust SDK cannot reach are left out of the list.
- Skills are not fetched from web addresses, and there are no references to other repositories.
- Tool servers: one connection for each folder instead of a shared one; no MCP Apps, Skills or Events.
- After a restart the model hears that the result of a background command is unknown and should be checked. opencode calls the
  command cancelled, although it may have gone on if the server crashed.
- Terminals are part of this program instead of `opencode-pty`, and have an interface of their own, described at the top of
  `src/http/terminal.rs`. Whoever opens one gets a picture of it and then its output; the last one to come can type. They end together
  with this server.
- The picture that a tool returned goes to Chat Completions models without its name (version 0.1.1 of the SDK).
- PDF files that need a password are sent as they are.
- Code Mode is the one that released versions of opencode have. What is behind its experimental switches is missing:
  scripts that go on in the background or after a restart, `agent()` and `llm()`, variables that stay between scripts,
  `path` and `Bun`, and `opencode://` addresses in `fetch`.
- A regular expression in a script that tries very many ways, such as `^(a+)+$` on a long text that does not fit, cannot be stopped.
  The session stays busy and a processor core is in use until the server ends. opencode gives up after about a second. This waits for
  releases of `regress` ([#140](https://github.com/ridiculousfish/regress/issues/140)) and `psychoscript`
  ([#80](https://github.com/anomalyco/psychoscript/pull/80)).

## What comes along

- The prompts, the texts of tools and skills, and the database schema come from [opencode](https://github.com/anomalyco/opencode),
  whose interface and behaviour this program follows. MIT license, see `LICENSE-opencode`.
- `src/model/catalog.bin`: the models of models.dev. To pack it again:
  `CATALOG=<snapshot.txt of opencode> cargo test pack_catalog -- --ignored`

## License

MIT, see `LICENSE`. What comes from opencode keeps its own notice, `LICENSE-opencode`.
