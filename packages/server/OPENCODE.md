# Thinkite's server and opencode

The server began as a rewrite of the one of [opencode](https://github.com/anomalyco/opencode) 2.6.7. Where nothing else is said here, it is
meant to behave the same. The tools have a list of their own, [`TOOLS.md`](TOOLS.md).

It does not touch the database of opencode, and refuses to work with it. A session can be brought over with
`/api/experimental/session/import`. The settings have the format of opencode 2, but files with the names of opencode are not read.
The variables `THINKITE_CONFIG`, `_CONFIG_CONTENT`, `_DISABLE_PROJECT_CONFIG`, `_DISABLE_CLAUDE_CODE`, `_DISABLE_CLAUDE_CODE_PROMPT`,
`_DISABLE_CLAUDE_CODE_SKILLS` and `_FLAGS` work like those that begin with `OPENCODE_`. Of the flags, only `project_overlay` does something.

Taken over from opencode 2.7.0:

- A subagent whose commands or subagents still run reports once they are over, with all that it said. A command started with
  `persistent` does not count.
- After a summary the model is told which subagents there are and what still runs in the background.
- What the user writes behind the name of a command is never run as a shell command.
- A permission rule for `read` or `edit` may name a file of the project by its whole path.
- A stop also ends a summary that is being written ahead of time.

## How it is compared

These tests look for differences. They do not prove that there are none, so please report what you find.

100 scenarios have to give the same replies, events, model input and database rows as in a recording. It was made when all the server did
was compared with a trimmed copy of the original one. 73 more were recorded with the released opencode 2.6.7, for what the copy says nothing
about: single models, settings, and what goes wrong. Other tests click at random and at the same moment, and stop the server in between.
How to run them is in [`conformance/`](conformance).

## Different on purpose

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
- Of the logins with a subscription or a browser only ChatGPT is there. GitHub Copilot, xAI, GitLab, DigitalOcean, Google AI plan, Poe
  and the OpenCode account are not. API keys work.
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
- No plugins, automations and worktrees, no tools for pictures and videos, and no skill for the browser.

## The list of models

`src/model/catalog.bin` holds the models of models.dev. To pack it again:
`CATALOG=<snapshot.txt of opencode> cargo test pack_catalog -- --ignored`
