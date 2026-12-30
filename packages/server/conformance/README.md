# Conformance tests

Checks that a server behaves like the TypeScript one of opencode 2.6.7, whatever language it is written in. The tests start the server as
a separate process, answer its model requests with a fake model, and use only its HTTP API. They import no server code.

## Compare with the recording

```sh
cargo build
bun conformance/run.ts --server "$PWD/target/debug/thinkite serve --port {port}" --prefix THINKITE
bun conformance/run.ts --server "…" --prefix THINKITE --only "text reply,permission"
```

`--server` is the command that starts the server. `{port}` is replaced. `--prefix` names its environment variables
(`<PREFIX>_CONFIG_DIR`, `_DB`, `_SERVER_PASSWORD`, `_DISABLE_MODELS_FETCH`). `--only` picks scenarios by name,
`--record` writes the recording anew, `--keep` keeps the server's folder.

Scenarios made with `bare(…)` (the file `00-skeleton.ts`) need no model, agents or commands: they only wait for
`/api/info` and the event feed. A new server can start with those.

The recording comes from thinkite, at a time when all it did was compared with a trimmed copy of the original server.
After a change on purpose, record the scenario anew and read the difference.

Each scenario gets its own server, folder and git project, so a new server can be tested one feature at a time. The recording
in `golden/` is text to read. For every step it holds the requests and their replies, the conversation as the user sees it, and what
the model was asked that it had not heard before:

```
# history
GET /api/session/ses#1/message?order=asc&limit=100 200
  user: DO shell {"command":"printf first"}
  shell {"command":"printf first"}
    completed: first
  (tool-calls, build, fake)
  text: Tool said: first
```

Bookkeeping is left out (`UNSEEN` in `lib/short.ts`): times, tokens, costs, snapshots. The scenarios in `21-apps.ts` look at what
would be missed: the events that the apps live on, what an answer costs, and whose title counts. Of a very long text only the two
ends are kept, and a checksum. IDs, paths and ports are replaced (`ses#1`, `<root>`, `<port 1>`). IDs are numbered in order of
appearance, so two places that name the same session still have to name the same session.

`endpoints.txt` lists the 97 endpoints that are compared; a full run reports any that no scenario calls.

## Compare with the released opencode

```sh
bun conformance/official.ts "$PWD/target/debug/thinkite serve --port {port}" THINKITE
bun conformance/official.ts "…" THINKITE "a part of a name"
```

The recording above has one made-up model and a new database. `official/` asks what those cannot
answer: rows that something else has left, the prompts and tools of single models, scripts that try to get around the rules,
settings from everywhere, and answers that break off. `official/answers.json` holds what opencode 2.6.7 did. To ask it
again, with opencode 2.6.7 installed (it runs in folders of its own):

```sh
bun conformance/official.ts --record
```

## Where thinkite differs on purpose

What `execute` tells the model, pictures only being shown when a script asks for them with `image()`, and one system prompt for
every model are thinkite's own.
The recordings therefore come from thinkite where the two differ. That is the name in the system prompt and of some tools, the missing
skills `opencode` and `report`, and what the model hears after a restart. The scenarios `model request`, `what tools give a script`,
`a script finds its tools` and `what the model hears of a script` differ in more. What was taken over from opencode 2.7.0 (see
[`OPENCODE.md`](../OPENCODE.md)) differs from 2.6.7 as well. To record one anew:

```sh
bun conformance/run.ts --server "…" --prefix THINKITE --only "model request" --record
bun conformance/official.ts "…" THINKITE "tools and prompts by model" --on-purpose
```

## `thinkite run`

```sh
bun conformance/errand.ts target/debug/thinkite
```

It has no server, so it has tests of its own: what is printed, permissions, work in the background, going on with a session,
and being stopped.

## `thinkite start`

```sh
bun conformance/start.ts target/debug/thinkite
```

Starts it with an older and a newer version of the same program: one server, the newest, which goes on with the work of the last one.

## `thinkite mcp`

```sh
bun conformance/mcp.ts target/debug/thinkite
```

Lists servers and signs in to one that wants a login. A script takes the place of the browser.

## The browser tools

```sh
./get-browser.sh darwin-arm64 target/browser   # or linux-x64, linux-arm64
THINKITE_BROWSER=target/browser/blood-browser bun conformance/browser.ts target/debug/thinkite
```

Keep it out of `target/debug`: beside the server it adds tools that the recordings do not have. Builds and looks at a page with a real browser. A second one stands in for that of the user. Chrome works in place of the first one.

## `thinkite serve` and `thinkite stop`

```sh
bun conformance/service.ts target/debug/thinkite
```

What clients on the same computer rely on: the entry that says where the server is, one server for each database, going on after a crash,
and `thinkite run` beside a server.

## Terminals

```sh
bun conformance/terminal.ts target/debug/thinkite
```

They have an interface of their own: coming back, several clients, editors, what is left when one closes, and tickets.

## Remote control

```sh
bun add --no-save @number0/iroh
bun conformance/remote.ts target/debug/thinkite
```

Another device, with the library that the phone uses: who may come in and for how long, requests, ports, folders, and signing out.
All of it stays on this computer. A second argument names a file next to which the library is installed already.

## Sign in with ChatGPT

```sh
bun conformance/chatgpt.ts target/debug/thinkite
```

With an OpenAI that is made up: signing in, what it refuses, renewing, models and requests of a plan, one that is used up, and signing out.

## Random order

```sh
bun conformance/random.ts --server "…" --prefix THINKITE --seeds 1-30
bun conformance/random.ts --server "…" --prefix THINKITE --seeds 101-115 --crash
```

Clicks at random in several sessions, sometimes at the same moment and sometimes with a crash in between, and then checks
nine rules, such as "a withdrawn message never reaches the model". A seed repeats the choices, not the exact timing.

## At the same moment

```sh
bun conformance/races.ts "$PWD/target/debug/thinkite serve --port {port}" THINKITE
```

Deletes sessions while they work and get messages, and kills the server at random moments. Afterwards nothing may be left
over or open.

## One thing between two others

```sh
cargo build --features pauses --target-dir target/pauses
bun conformance/order.ts "$PWD/target/pauses/debug/thinkite serve --port {port}" THINKITE
bun conformance/random.ts --server "env PAUSE_SEED={seed} $PWD/target/pauses/debug/thinkite serve --port {port}" \
    --prefix THINKITE --seeds 1-30
```

Some mistakes only show if a message or a stop comes in at the worst moment. With the feature `pauses` the server can be held at
certain places (`pause::at` in the code, made with `fail-parallel`). `order.ts` holds it there, does something, and lets it go on, so the
worst moment comes every time. With `PAUSE_SEED` the server dawdles now and then by itself, before and after it uses the database. A seed
repeats where it dawdles, not what else the system does. Releases are built without any of this.

## Not compared

- The order of the fields in a JSON object.
- "Read this list again" events (`provider.updated` and the like): their number depends on timing. Steps that need one ask for it.
- How a reply is cut into pieces, and how often a tool reports progress.
- The order of two tool calls that run at the same time.
- Real accounts, real models, real web searches, and Windows. On Linux, only what `memory.py` does.

## Behaviour of the original that is recorded as it is

- Withdrawing a message that was already delivered answers 204 as if it had worked; only the event `session.inbox.cancelled` tells.
- A permission request that ends because its session was stopped or deleted is not announced.
- A message that arrives while its session is being deleted starts a new turn, and the delete waits for that turn, for
  ever if it asks for permission (`random.ts` answers it and counts it).
- A rewind that is still running when its session is deleted leaves one event and one counter row behind (`random.ts` allows it).
- `POST /api/session/:id/shell` with an ID that was used before runs the command a second time and only then answers 500.
- `GET /api/location` for a path that is a file answers 500 (404 when there is nothing).

## Memory

`bun conformance/memory.ts run-10-same` compares with opencode 2.6.7, which has to be installed, in folders of its own.

`memory.py` compares with other agents, on Linux only: several sessions at once do the same work with a scripted model, and
it adds up the memory of the server and everything it has started. `--long` has thirty turns for each session.
The numbers in the README are from December 2026, five runs each (three with `--long`), on 2 cores of an x64 server.

```bash
python3 conformance/memory.py --sessions 1,5,10 thinkite=PATH opencode=PATH jcode=PATH crush=PATH pi=PATH
```
