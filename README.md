# Thinkite

**A coding agent for all your computers.** Run it on your Mac or Linux machine, and pick it up from your phone.

<p>
  <a href="https://thinkite.dev/mac"><img alt="Download for Mac" src="https://img.shields.io/badge/Download-Mac-000000?style=for-the-badge&logo=apple&logoColor=white" /></a>
  <a href="#install"><img alt="Install on Linux" src="https://img.shields.io/badge/Install-Linux-FCC624?style=for-the-badge&logo=linux&logoColor=white" /></a>
  <a href="https://thinkite.dev/ios"><img alt="iPhone beta" src="https://img.shields.io/badge/Beta-iPhone-0D96F6?style=for-the-badge&logo=apple&logoColor=white" /></a>
  <a href="https://thinkite.dev/extension"><img alt="Extension for Chrome and Edge" src="https://img.shields.io/badge/Extension-Chrome-34A853?style=for-the-badge&logo=googlechrome&logoColor=white" /></a>
</p>

https://github.com/user-attachments/assets/61d8d713-2b97-493e-8078-533a3fc5276d

## What it does

- **Work from anywhere.** Start a chat on one computer, follow it on another, and answer the agent from your phone. When it starts a web server on your computer, the page opens on your phone too.
- **In your own browser.** Hand the agent a tab of your Chrome or Edge with one click. It works on the page you see, signed in as you are.
- **It looks at what it builds.** With a small browser of its own, the agent opens the page it made and sends you a screenshot, even on a Linux machine without a screen.
- **Your own models.** Your ChatGPT plan, an API key, or any compatible endpoint. The key stays on the computer that uses it.

The Mac app also has terminals, diffs, subagents, skills and MCP servers.

## Install

**Mac** (Apple Silicon): [download the app](https://thinkite.dev/mac) and connect your ChatGPT plan or add an API key.

**Linux**: install the program and sign in. You can connect your models from your phone.

```bash
curl -fsSL https://thinkite.dev/install.sh | sh
thinkite login
```

**iPhone** (iOS 26): [join the beta](https://thinkite.dev/ios) and sign in to the same account.

**Chrome or Edge**: [add the extension](https://thinkite.dev/extension) and click its button to hand over a tab. The app sees only those tabs.

## Why I built it

To learn how a good harness works, which is everything around the model, and to find out what it needs at least. And to use DeepSeek every day: I haven't found a harness for it that works the way I want.

The idea in a minute:

https://github.com/user-attachments/assets/10f6c431-2ff1-4942-a24f-ee875cbbe5bb

## What I found

**Changing the harness did not change the score in a way I could measure.** I gave DeepSeek V4.1 Flash to three harnesses, with 10 tasks from Terminal-Bench 4.1 and 10 from WebArena-Pro, three times each. The differences are within chance. It is a small test, but [a much larger study](https://arxiv.org/abs/2612.05657) also found that the score rarely changes.

| | Coding tasks passed | Web tasks, average score |
|---|---|---|
| OpenCode 2.6.7 | 28 of 30 | 0.76 |
| pi 1.12.0 | 25 of 30 | 0.64 |
| Thinkite 0.7.0 | 26 of 30 | 0.73 |

**Saving tokens has a price.** On the web tasks pi sent the model 46% less new input than OpenCode, but cost only 28% less and needed 12% more requests. On the coding tasks there was no clear difference.

So I don't try to raise a score. I work on what does differ: how much memory a harness takes, where it can run, and how it feels to use.

## What I think

**1. A harness should be a server, with the apps as its clients.** Each of your devices shows the same chat, up to the last word. One chat can start another and send it messages. And the work goes on when you close the app.

**2. The server should be light. The interface doesn't have to be.** A light server can run on any machine and stay there. So the server is written in Rust, and the Mac app uses Electron.

| Memory of the server | 1 chat | 5 chats | 10 chats |
|---|---|---|---|
| **Thinkite 0.7.0** | **46 MB** | **51 MB** | **56 MB** |
| OpenCode 2.6.7 | 287 MB | 333 MB | 382 MB |
| pi 1.12.0 | 85 MB | 287 MB | 536 MB |

<sub>On Linux with 2 cores, without an interface, after short tasks with a scripted model (medians). pi has no server, so each chat is a process of its own. Thinkite also does less than OpenCode, which is part of the difference. [More programs and long chats](packages/server/README.md).</sub>

**3. Devices should talk to each other directly.** That usually has less delay than a detour through a server somewhere. Devices connect with [iroh](https://www.iroh.computer/), and a relay helps only when there is no other way. Either way the connection is encrypted from end to end.

## What I guess, but have not tested

- **Long tool descriptions may hurt the score less than people say.** In one task with 298 tools, three other harnesses put all the descriptions into the prompt, and all three solved it. That was one task, run once.
- **Long tasks may tell harnesses apart better.** Work that takes hours, where old parts of the chat have to be summed up, asks more of a harness.

## Before you start

- Thinkite is young. A mistake in it can damage or lose chats, and it makes no backup.
- The agent changes files and runs commands on your computer.
- The agent's own browser has had no security audit. Don't send it to websites that you don't trust.
- There is no app for Windows, Android or Intel Macs, and no window on Linux: you use it from your phone or your Mac.
- There are no plugins, and of the subscriptions only ChatGPT works.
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
