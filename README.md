# Thinkite

**A coding agent for all your computers.** Run it on your Mac or Linux machine, and pick it up from your phone.

https://github.com/user-attachments/assets/84c0fec1-caef-47c7-bbfe-5d95e2d068d8

[Website](https://thinkite.dev) · [Download for Mac](https://thinkite.dev/mac) · [Linux](#install) · [iPhone beta](https://thinkite.dev/ios)

## What it does

- **Work from anywhere.** Sign in to the same account on each computer and on your phone. Start a chat on one, follow it on another, and answer the agent from there. When it starts a web server on your computer, the page opens on your phone too.
- **In your own browser.** Hand the agent a tab of your Chrome or Edge with one click. It works on the page you see, signed in as you are.
- **It looks at what it builds.** The agent has a small browser of its own, too. It opens the page it made, clicks through it and sends you a screenshot. That works without Chrome, and on a Linux machine without a screen.
- **Your own models.** Use your ChatGPT plan, an API key from Anthropic, OpenAI, Google, DeepSeek and others, or the address of any compatible endpoint. The key or the sign-in stays on the computer that uses it.

The Mac app also has terminals, diffs, subagents, skills and MCP servers.

## Install

**Mac** (Apple Silicon): [download the app](https://thinkite.dev/mac), open it, and connect your ChatGPT plan or add an API key.

**Linux**: install the program, then put the computer into your account. You can connect your models from your phone.

```bash
curl -fsSL https://thinkite.dev/install.sh | sh
```

```bash
thinkite login
```

**iPhone** (iOS 26): [join the beta](https://thinkite.dev/ios) and sign in to the same account.

**Chrome or Edge**: [add the extension](https://thinkite.dev/extension) to work in your own browser. Click its button in the toolbar to hand a tab to Thinkite, and click again to take it back. Only the tabs in the Thinkite tab group reach the app. To keep the agent out of them, turn off **Let the agent use your browser** in Settings.

## Why I built it

- **To learn how a good harness works.** A harness is everything around the model: the tools, the prompts, and what goes into the context. Building one and comparing it taught me more than reading about it.
- **To find out what it needs at least.** My list: chats that survive a restart, permissions, compaction of long chats, subagents, skills and MCP. No plugins, and no special prompts for each model.
- **To use DeepSeek every day.** I haven't found a harness for it that works the way I want, so I made one. Other models work in it too.

## What I found

I gave the same model, DeepSeek V4.1 Flash, to three harnesses: 10 coding tasks from Terminal-Bench 4.1 and 10 web tasks from WebArena-Pro, three times each. That is a small test, so read it as a hint.

**1. Changing the harness did not change the score in a way I could measure.** The differences below are within chance; an earlier build of Thinkite, for example, passed 20 of 20. [A much larger study](https://arxiv.org/abs/2612.05657), with eight models in Claude Code, Codex and pi, also found that the score rarely changes, but that the cost can differ a lot.

| | Coding tasks passed | Web tasks, average score |
|---|---|---|
| OpenCode | 28 of 30 | 0.76 |
| pi | 25 of 30 | 0.64 |
| Thinkite 0.7.0 | 26 of 30 | 0.73 |

**2. Saving tokens is not saving the same amount of money.** On the web tasks pi sent the model 46% less new input than OpenCode, but cost only 28% less, because the bill also has cached input and output in it. On the coding tasks there was no clear difference in either.

**3. Saving tokens has a price.** On the web tasks the model reached the tools through scripts. In pi, 78% of these scripts cut the result down before the model saw it, in OpenCode 17%. That saves tokens, but pi needed 12% more requests, and the model cannot see what was cut.

That is why I don't try to raise a score. I work on what does differ from one harness to the next: how much memory it takes, where it can run, and how it feels to use.

## What I think

The idea in a minute:

https://github.com/user-attachments/assets/a40f98f7-c849-410d-99d6-d544d72236ab

<sub>The scores and the memory in it were measured with Thinkite 0.7.0, OpenCode 2.6.7 and pi 1.12.0.</sub>

**1. A harness should be a server, with the apps as its clients.** The chats of a computer are in one place, so each of your devices shows the same thing, up to the last word. Agents can write to each other too: one chat can start another and send it messages. And the work goes on when you close the app.

**2. The server should be light. The interface doesn't have to be.** If the harness hardly changes the score, it should at least not be in the way. A light server can run on any machine and stay there. So the server is written in Rust, and the Mac app uses Electron.

| Memory of the server | 1 chat | 5 chats | 10 chats |
|---|---|---|---|
| **Thinkite 0.7.0** | **46 MB** | **51 MB** | **56 MB** |
| OpenCode 2.6.7 | 287 MB | 333 MB | 382 MB |
| pi 1.12.0 | 85 MB | 287 MB | 536 MB |

<sub>Without an interface, on Linux with 2 cores, after short tasks (medians). A script played the model, so that all had the same to do. pi has no server, so each chat is a process of its own. Thinkite also does less than OpenCode, which is part of the difference. [More programs and long chats](packages/server/README.md).</sub>

**3. Devices should talk to each other directly.** Most of the time the direct way has less delay than a detour through a server somewhere, so what you type and what the agent answers show up sooner. Devices connect peer to peer with [iroh](https://www.iroh.computer/), and a relay helps only when the network leaves no other way. Either way the connection is encrypted from end to end.

## What I guess, but have not tested

- **Long tool descriptions may hurt the score less than people say.** In one task with 298 tools, three harnesses (Thinkite was not one of them) put all the descriptions into the prompt, and all three solved it. That was one task, run once. A fair test would run the same tasks with and without hundreds of tools that they don't need.
- **Long tasks may tell harnesses apart better.** Short ones are good for noticing that something broke. Work that takes hours, where old parts of the chat have to be summed up, asks more of a harness.

## Before you start

- Thinkite is young. A mistake in it can damage or lose chats, and it makes no backup.
- The agent changes files and runs commands on your computer.
- The agent's own browser is young as well and has had no security audit. Don't send it to websites that you don't trust.
- Models need a ChatGPT plan or an API key. Other subscriptions, such as GitHub Copilot, don't work, and there are no plugins.
- There is no app for Windows, Android or Intel Macs. On Linux there is no window: you use it from your phone or your Mac.
- Claude wrote most of the code. What to build, what to leave out and how to test it was up to me.

What leaves your devices, and what doesn't, is described in [Privacy](https://thinkite.dev/privacy).

## In this repository

| Folder | What it is |
|---|---|
| [`packages/server`](packages/server) | the agent and its server, and the `thinkite` command, in Rust |
| `packages/desktop` | the Mac app: Electron and React |
| `packages/app` | the iPhone app: Expo and React Native |
| `packages/browser-extension` | the extension for Chrome and Edge |
| `packages/client`, `packages/protocol` | what the apps share: the data of the chats, and the messages between devices |
| [`packages/account`](packages/account) | the account service: sign-in and the list of your computers |
| `packages/web`, `packages/website` | app.thinkite.dev and thinkite.dev |

To build it you need [bun](https://bun.sh) and [Rust](https://rustup.rs):

```bash
bun install
bun run --cwd packages/desktop server   # builds the server
bun run --cwd packages/desktop dev      # opens the Mac app
bun run typecheck && bun run test
```

## License and thanks

[Apache-2.0](LICENSE). The server is a rewrite in Rust of the server of [OpenCode](https://opencode.ai), which is under the [MIT license](packages/server/LICENSE-opencode). The agent's own browser is [Blood Browser](https://github.com/context-dot-dev/blood-browser), and its browser tools come from [browse](https://github.com/anomalyco/browse). Diffs are drawn by [`@pierre/diffs`](https://diffs.com).

Thinkite is an independent project. It is not affiliated with OpenCode, pi, or any model provider.
