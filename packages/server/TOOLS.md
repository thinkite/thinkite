# Where the tools come from

What the agent can use, and how each tool relates to [opencode](https://github.com/anomalyco/opencode) 2.6.7. The changes up to 2.7.0
have been looked through. Look here first when a new version of opencode is out: a change to a tool of the first two tables may be worth
taking over, one to the others is not.

"Ported" means that the tool does the same and says the same to the model, and that its code was written anew in Rust. In opencode the
tools are in `packages/core/src/tool/plugin/`. The texts here are in `src/tool/definitions.json`, unless the table says otherwise.

## Ported from opencode

| Tool | Here | In opencode | Different here |
|---|---|---|---|
| `read` | `read.rs` | `read.ts` | |
| `write`, `edit` | `write.rs` | `write.ts`, `edit.ts` | |
| `patch` | `write.rs`, `patch/` | `patch.ts` | |
| `glob`, `grep` | `search.rs` | `glob.ts`, `grep.ts` | |
| `shell` | `shell.rs` | `shell.ts` | `THINKITE_SESSION_ID` instead of `OPENCODE_SESSION_ID`; `persistent` as in 2.7.0 |
| `subagent` | `subagent.rs` | `subagent.ts` | reports once its background work is over, as in 2.7.0 |
| `question` | `question.rs` | `question.ts` | |
| `skill` | `skill.rs` | `skill.ts` | |
| `webfetch` | `web.rs` | `webfetch.ts` | gone from opencode since 2.7.0, see below |
| `websearch` | `web.rs`, `../websearch.rs` | `websearch.ts` | |

## Ported, with changes

A script reaches those with a dot in their name as `tools.<name>`. The permission rules call them `harness_…`.

| Tool | Here | In opencode | Different here |
|---|---|---|---|
| `execute` | `execute.rs`, `../script/` | `codemode/` | more advice on returning little; a picture is only shown when the script asks for it with `image()`; nothing of what is behind experimental switches |
| `harness.list_mcp_resources`, `harness.read_mcp_resource` | `mcp.rs` | `mcp-resource.ts`: `opencode.…` | the name |
| `harness.models` | `models.rs` | `opencode.ts`: `opencode.models` | the name; only models that chat, because there are no tools for the others |
| `harness.create_session` | `sessions.rs` | `cross-session.ts`: `opencode.session.create` | the name |
| `harness.prompt_session` | `sessions.rs` | `cross-session.ts`: `opencode.session.prompt` | the name |

## Our own

| Tool | Where | What for | The nearest in opencode |
|---|---|---|---|
| `server` | `server.rs` | runs a web page or API server that the user can open on their phone too | none |
| `harness.list_sessions` | `sessions.rs` | finds another session by its title, to write to it | `opencode.session.search`, which also searches what was said, needs an index, and is behind the switch `sqlite_fts` |
| `browse.tabs` | `../browser/mod.rs` | lists, opens and closes tabs, in the agent's own browser or the user's | `tabs` of browse, which goes with its own program |

## From browse

`browse.navigate`, `snapshot`, `click`, `fill`, `type`, `press`, `select`, `hover`, `drag`, `scroll`, `eval`, `wait_for`, `dialog`,
`upload`, `emulate`, `screenshot`, `console` and `network` are the tools of [browse](https://github.com/anomalyco/browse), by the
makers of opencode. Its crates are in `Cargo.toml`, at one commit, and we keep its texts. `src/browser/` gives them a browser:

- By default the agent's own, which nobody sees: Blood Browser, in the version that `get-browser.sh` names. Each session has one, and
  its subagents share it. It opens pages of this computer and its network only.
- With `browser: "user"` for a new tab, the user's. The desktop app passes on what goes to the tabs that its extension holds there. If
  that is not possible, the agent gets an error that says why. It never gets the other browser instead.

Left out are `webmcp`, `pdf`, `recording` and `screenshot_diff`, because a page that one builds rarely needs them, and what belongs to
browse's own program. With a new version of browse or of the browser, run `conformance/browser.ts` before anything else.

## In opencode, but not here

"Switch" means that released versions of opencode do not have it either, unless it is switched on under `experimental`.

| Tool | What it does | Switch |
|---|---|---|
| `opencode.session.rename` | gives a session another title | |
| `opencode.session.move` | takes a session to another folder | |
| `opencode.session.interrupt` | stops a session | |
| `opencode.worktree_create`, `_list`, `_remove` | git worktrees | |
| `opencode.list_mcp_events` | events of tool servers | |
| `automation.…` | prompts that run by the clock or on an event | |
| `classify` | labels and rates with a small model | |
| `generate_image`, `generate_video` | pictures and videos | |
| `opencode.session.search`, `opencode.session.read` | searches and reads other sessions | `sqlite_fts` |
| `todowrite` | a list of what is to do | `todo` |
| `cancel` | cancels work in the background | `full_codemode` |
| `agent()`, `llm()` in scripts | many subagents or model calls from one script | `codemode_agents` |
| `opencode.artifact_…` | pages to publish | `artifacts` |
| `machine.…`, `cd` | work on other computers | `machines` |

## Open: `webfetch`

opencode 2.7.0 has no `webfetch` any more: a script calls `fetch` instead. What went with it is that a page comes as Markdown, and that it
is asked for like a browser would. Without these a script gets raw HTML, and some sites refuse it. So the tool stays here for now.

It could go once scripts have both: a function `markdown(html)` (`src/page.rs` does the work already) and the browser's `User-Agent` in
`fetch`. The agent `explore` may not run scripts yet and would need `execute` then.

## When a tool changes

A new tool, or a change to what is different, belongs into these tables. How the tools behave is compared with opencode by the
scenarios in [`conformance/`](conformance).
