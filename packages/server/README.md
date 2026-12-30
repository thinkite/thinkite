# Thinkite's server

**The coding agent behind [Thinkite](https://thinkite.dev), as one small program in Rust.** It keeps the chats of a computer, runs the
agent, and serves your devices. Ten chats at once take 56 MB of memory.

The apps for the Mac and the iPhone are its clients. It has no interface of its own: other programs talk to it over HTTP, and
`thinkite run` gives it one task on the command line.

## What it does

- **Work that goes on.** Chats belong to the server, not to a window. After a restart it goes on with what was cut off.
- **Any model** with an API key: Anthropic, OpenAI, Google, DeepSeek and others, or the address of any compatible endpoint. OpenAI's
  models also work on a ChatGPT plan.
- **Tools** for files, commands, search and the web, and MCP servers. The model can call them from a script, so that only the result
  has to go into the conversation. [`TOOLS.md`](TOOLS.md) lists them all.
- **Agents that work together.** An agent can start subagents, and one chat can find another and write to it.
- **Your other devices.** They connect peer to peer with [iroh](https://www.iroh.computer/), encrypted from end to end.
- **Your own rules**: permissions, agents, commands, skills and `AGENTS.md`.

## Before you start

- This is an experiment, and little used so far. A mistake in it can damage or lose chats. It makes no backup.
- The agent changes files and runs commands on your computer.
- Models need an API key or a ChatGPT plan. You sign in to ChatGPT from the Mac app or the iPhone, not from the command line. Other
  subscriptions, such as GitHub Copilot, do not work.
- There are no plugins.
- Most of the code was written by Claude. There are [many tests](conformance), but they cannot find everything.

## Install

It is part of the [Mac app](https://thinkite.dev/mac). To have it alone, on Linux (x64, arm64) or a Mac with Apple silicon:

```sh
curl -fsSL https://thinkite.dev/install.sh | sh
```

Or build it with Rust, in a copy of this repository: `cargo install --path packages/server --locked`.

The agent can open the pages that it builds: next to the program lies [Blood Browser](https://github.com/context-dot-dev/blood-browser),
a small browser without a window. If you built the program yourself, `packages/server/get-browser.sh` fetches it. It is young and was
not audited, so it opens only pages of your computer and your network. On an x64 processor it needs AVX2; without that, the agent has
no browser tools.

Then add a model provider. In the app that is **Settings › Devices**, also for another computer in your account. Without the app,
`thinkite run` and `thinkite serve` also take a key from the environment, for example `DEEPSEEK_API_KEY`.

## Use

| Command | What it does |
|---|---|
| `thinkite serve` | runs the server until Ctrl+C, on `127.0.0.1:4096` unless `--hostname` and `--port` say otherwise. It goes on with whatever the last one was cut off from |
| `thinkite start` | makes sure that a server runs in the background, for programs that need one. There is one for each user, the newest: a newer program replaces an older server and goes on with its work, and an older program uses a newer server. After `thinkite login` on Linux it is systemd that starts it, also after a crash |
| `thinkite stop` | stops it, however it was started |
| `thinkite upgrade` | puts the newest release in the place of this program. A running server goes on with it. A trial version such as 0.7.0-alpha.1 also finds newer trials |
| `thinkite run "What does this project do?"` | gives the agent one task and prints what it does, without a server |
| `thinkite login` | puts this computer into your Thinkite account, so that your other devices can reach it. It shows a link to open on any device, where you sign in (or sign up) with Apple, Google or your email address and allow it. On Linux with systemd, the server also starts together with the computer |
| `thinkite logout` | takes it out again. The app on this computer uses the same sign-in, so it is signed out too |
| `thinkite devices` | shows the devices that are signed in to your account |
| `thinkite status` | tells whether the server runs, which account this computer is in, and whether your devices can reach it |
| `thinkite mcp list` | shows the MCP servers of the current folder and whether they work |
| `thinkite mcp auth [name]` | signs in to one of them with the browser, and `thinkite mcp logout <name>` forgets it |

There is one server for a database. While it runs, `~/.local/state/thinkite/service.json` says where it listens, which version it is,
and what its password is; only you can read that file. The user name is `opencode`. The password is a new one each time, and is
printed at the start, unless `THINKITE_SERVER_PASSWORD` is set.

With `thinkite run`, nobody is there to answer, so whatever needs permission is refused. `--auto` allows it instead, except what your
settings deny. It works beside a server, but not on a chat that the server is working on. If one is at work while a server starts,
the server leaves what was cut off to its next start.

## Settings

They are in `~/.config/thinkite/thinkite.json`, and for one project in its `thinkite.json` or `.thinkite` folder. The easiest way is to
ask the agent to change them: it knows how. [`src/skill/thinkite.md`](src/skill/thinkite.md) is what it reads, and describes them all.
Chats and accounts are in `~/.local/share/thinkite/thinkite.db`.

| Variable | Meaning |
|---|---|
| `THINKITE_CONFIG` | one more settings file |
| `THINKITE_CONFIG_CONTENT` | settings given directly, as JSON |
| `THINKITE_DISABLE_PROJECT_CONFIG` | leaves out the settings of projects |
| `THINKITE_DISABLE_CLAUDE_CODE` | leaves out `CLAUDE.md` and the skills in `.claude`. `…_PROMPT` and `…_SKILLS` at the end leave out only one of them |
| `THINKITE_CONFIG_DIR` | another folder for the settings |
| `THINKITE_DB` | another database |
| `THINKITE_SERVER_PASSWORD` | the password of the server |
| `THINKITE_COMPUTER_NAME` | what your other devices call this computer |
| `THINKITE_ACCOUNT_URL` | another account service |
| `THINKITE_ACCOUNT_KEYS` | its public keys, for remote control |
| `THINKITE_LOG` | what to log, for example `debug` |
| `THINKITE_BROWSER` | another browser for the agent, for example Chrome |
| `THINKITE_DISABLE_MODELS_FETCH` | keeps the model catalog that was built in instead of asking models.dev for a newer one |

## Memory

| | Thinkite 0.7.0 | OpenCode 2.6.7 | [jcode](https://github.com/1jehuang/jcode) 1.12.0 | [Crush](https://github.com/charmbracelet/crush) 1.2.1 | [pi](https://github.com/earendil-works/pi) 1.12.0 |
|---|---|---|---|---|---|
| 1 session, short tasks | **46 MB** | 287 MB | 69 MB | 91 MB | 85 MB |
| 5 sessions, short tasks | **51 MB** | 333 MB | 70 MB | 92 MB | 287 MB |
| the same, 30 seconds later | **50 MB** | 302 MB | 61 MB | 92 MB | 278 MB |
| 10 sessions, short tasks | **56 MB** | 382 MB | 71 MB | 94 MB | 536 MB |
| 5 sessions, long conversations | 77 MB | 398 MB | **76 MB** | 105 MB | 358 MB |
| the same, 30 seconds later | 77 MB | 340 MB | **76 MB** | 105 MB | 351 MB |
| Start | **0.01 s** | 0.17 s | **0.01 s** | 0.03 s | 0.27 s |

Memory of the servers, without an interface, on Linux x64 with 2 cores (medians of 3 to 12 runs). pi has no server, so each session is
a process. A script played the model, so that all had the same to do: five turns, or thirty with files to read. The programs do not all
do the same: Thinkite does less than OpenCode, which is part of the difference. Try it yourself: [`conformance/memory.py`](conformance).

## How it is built

[`CODE.md`](CODE.md) describes the program, and [`conformance/`](conformance) its tests. It has been used on macOS with an Apple chip.
On Linux it was installed and did the work of the commands above, but nobody has used it there day by day.

**A known problem:** a regular expression in a script that tries very many ways, such as `^(a+)+$` on a long text that does not fit, cannot be stopped. The
chat stays busy and a processor core is in use until the server ends. This waits for releases of `regress`
([#140](https://github.com/ridiculousfish/regress/issues/140)) and `psychoscript`
([#80](https://github.com/anomalyco/psychoscript/pull/80)).

## Where it comes from

It began as a rewrite of the server of [OpenCode](https://github.com/anomalyco/opencode). The HTTP interface, the database schema, and most
prompts and texts of tools come from there. [`OPENCODE.md`](OPENCODE.md) says what is different. The people of OpenCode do not make or
support it.

The list of models comes from [models.dev](https://models.dev).

## License

MIT, see [`LICENSE`](LICENSE). What comes from OpenCode keeps its own notice, [`LICENSE-opencode`](LICENSE-opencode).
