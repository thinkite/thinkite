# Settings of Thinkite

Everything below is all there is: do not guess other fields, and do not look for documentation elsewhere.

## Files

- For all projects: `${CONFIG}/thinkite.json` or `thinkite.jsonc`. Use the one that exists.
- For one project: `thinkite.json(c)` or `.thinkite/thinkite.json(c)`, in the working folder or any folder above it. The closer one counts more, `.thinkite` more than a file next to the code, and every project file more than the one for all projects.
- Agents, commands and skills are Markdown files in `${CONFIG}/` or `.thinkite/`, see below.

Change the settings for all projects unless the user means only this one.

Read the file first and leave everything else in it as it is, comments too. Comments and commas at the end are allowed. A file that cannot be parsed is ignored as a whole, and a value that does not fit is left out without telling you, so check your change.

Changes count at once. Nothing has to be restarted.

`{env:NAME}` is replaced by an environment variable and `{file:path}` by the content of a file. Never write a key or password into the settings: use one of these.

## MCP servers

They are under `mcp.servers`, not directly under `mcp`:

```json
{
  "mcp": {
    "servers": {
      "docs": { "type": "remote", "url": "https://example.com/mcp" },
      "tracker": {
        "type": "remote",
        "url": "https://example.com/tracker",
        "headers": { "Authorization": "Bearer {env:TRACKER_TOKEN}" }
      },
      "files": {
        "type": "local",
        "command": ["npx", "-y", "some-mcp-server"],
        "environment": { "NAME": "value" }
      }
    }
  }
}
```

- `command` is a list: the program and each argument on its own. `cwd` is optional.
- `"disabled": true` switches a server off.
- `timeout` is an object with `startup`, `catalog` and `execution`, in milliseconds.
- `"codemode": false` gives the model the tools directly instead of inside `execute`.

Check that it works, in the folder of the project: `"${PROGRAM}" mcp list` shows each server and what is wrong with it. If it says that the server does not run, `search({ namespace: "docs" })` inside `execute` lists its tools instead. The user sees the same in Settings → Extensions → MCP.

If a server needs a sign-in, run `"${PROGRAM}" mcp auth <name>` in the background and tell the user to sign in on the page that opens in the browser. It ends when they are done, or after ten minutes. If no browser opens, give them the address it prints. `mcp logout <name>` forgets the sign-in. A server that takes a token instead gets it through `headers`.

## Skills

`skills/<id>/SKILL.md` in `${CONFIG}/` or `.thinkite/`. Those in `.claude/skills` and `.agents/skills`, of the project and of the home folder, count as well. `"skills": ["~/more/skills"]` in the settings adds folders.

```markdown
---
name: release
description: What it is for and when to use it. The model decides by this.
---

The instructions.
```

`disable-model-invocation: true` leaves it to the user to call it.

## Commands

`commands/<name>.md`. The user runs it as `/name arguments`.

```markdown
---
description: Review one file
---

Review $1. Changes so far: !`git diff --stat`
```

`$ARGUMENTS` is all the user wrote, `$1` the first word. The output of !`command` is filled in. Optional: `agent`, `model`, and `subagent: true` to run it in a session of its own.

## Agents

`agents/<id>.md`. The text is its system prompt.

```markdown
---
description: Reviews code without changing it
mode: subagent
model: anthropic/claude-sonnet-5-6
permissions:
  - { action: edit, resource: "*", effect: deny }
---

You review code.
```

`mode` is `subagent` (other agents call it), `primary` (the user chooses it) or `all`. Without `model` it uses that of the session. Optional: `steps`, the most rounds it may take, `hidden`, `disabled`. To change an agent that comes with Thinkite (`build`, `plan`, `general`, `explore`), write only what differs under `agents.<id>` in the settings.

## Permissions

```json
{
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "shell", "resource": "git status *", "effect": "allow" }
  ]
}
```

The last rule that fits decides. `effect` is `allow`, `ask` or `deny`; `*` stands for anything. Actions are `shell` (the resource is the command), `read`, `edit` and `external_directory` (a path), `glob`, `grep`, `webfetch`, `websearch`, `subagent`, `skill`, `question`, and `<server>_<tool>` for the tools of MCP servers. Do not loosen permissions unless the user asks for it.

## Instructions

`AGENTS.md` in a project, or `${CONFIG}/AGENTS.md` for all. `"instructions": ["docs/rules.md", "https://…"]` in the settings adds files, patterns and pages.

## Models and providers

`"model": "provider/model"` is the usual model, `"default_agent"` the usual agent. Providers and their keys are added in Settings → Providers. Do not ask for a key in the conversation.

## Others

- `shell`: path of the shell for commands and terminals.
- `compaction`: `{ "auto": true, "buffer": "20%", "keep": { "tokens": 15000 } }`, when and how a long conversation is summed up.
- `tool_output`: `{ "max_lines": 2000, "max_bytes": 51200 }`, how much of an output the model gets.
- `snapshots`: `false` switches off undoing changes to files.

There are no plugins, formatters, language servers, references or themes, and files called `opencode.json` are not read.

## When something is wrong

- Settings → Server shows whether the server runs, Settings → Extensions which MCP servers and skills it found.
- `${STATE}/server.log` has its messages, for example about settings that do not fit.
- Never change or delete the database or `service.json`.
