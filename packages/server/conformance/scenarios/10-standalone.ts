// What a client of its own needs to look around: where it is, which projects there are, files, open requests, single
// messages, the changes of a turn, and commands and environment of a session.
import fs from "node:fs"
import path from "node:path"
import { bare, scenario } from "../lib/scenario"

const NOBODY = `ses_${"0".repeat(12)}${"a".repeat(14)}`, NOTHING = `msg_${"0".repeat(12)}${"a".repeat(14)}`
const allow = () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })

export default [
  bare("where am I", async (t) => {
    const elsewhere = path.join(t.server.root, "plain")
    fs.mkdirSync(path.join(elsewhere, "inner"), { recursive: true }); fs.mkdirSync(t.file("src/deep"), { recursive: true })
    await t.step("locations", async () => {
      await t.call("GET", "/api/location"); await t.call("GET", t.at("/api/location")); await t.call("GET", t.at("/api/location", t.file("src/deep")))
      await t.call("GET", t.at("/api/location", path.join(elsewhere, "inner"))); await t.call("GET", t.at("/api/location", path.join(t.server.root, "gone"))); await t.call("GET", t.at("/api/location", t.file("a.txt")))
    })
    await t.step("projects", async () => {
      const list = async (query: string) => { const r = await t.server.fetch("GET", `/api/project${query}`); t.used.add("GET /api/project"); t.note(`projects ${query}`, r.status === 200 ? r.body.sort((a: any, b: any) => (a.canonical < b.canonical ? -1 : 1)) : r) }
      await list(""); await list("?archived=true"); await list("?archived=false"); await list("?archived=x")
    })
  }),

  bare("list and read files", async (t) => {
    const put = (name: string, content: string | Uint8Array) => { fs.mkdirSync(path.dirname(t.file(name)), { recursive: true }); fs.writeFileSync(t.file(name), content); fs.utimesSync(t.file(name), 1767225600, 1767225600) }
    put("a.txt", "one\ntwo\n"); put(".gitignore", "skipped/\n"); put("skipped/x.txt", "x\n"); put("src/B.ts", "b\n"); put("src/a.ts", "a\n"); put("src/deep/c.ts", "c\n"); put("Zed.md", "# z\n"); put("caf\u00e9 1.txt", "accent\n")
    put("page.html", "<p>hi</p>"); put("empty", ""); put("dot.png", Buffer.from("iVBORw0KGgo=", "base64")); put("100%.txt", "percent\n")
    fs.symlinkSync(t.file("a.txt"), t.file("link.txt")); fs.symlinkSync(t.file("src"), t.file("linked")); fs.writeFileSync(path.join(t.server.root, "outside.txt"), "secret\n"); fs.symlinkSync(path.join(t.server.root, "outside.txt"), t.file("leak.txt"))
    const list = (p?: string) => t.call("GET", t.at(`/api/fs/list${p === undefined ? "" : `?path=${encodeURIComponent(p)}`}`))
    await t.step("list", async () => { for (const p of [undefined, "", "src", "src/", "./src/deep", t.file("src"), "..", "linked", "a.txt", "gone"]) await list(p) })
    const show = ["content-type", "content-length", "content-disposition", "content-security-policy", "x-content-type-options", "cache-control", "etag", "last-modified", "accept-ranges", "content-range"]
    const read = (name: string, headers: Record<string, string> = {}, method = "GET") => t.plain(`${method} ${name} ${JSON.stringify(headers)}`, method, t.at(`/api/fs/read/${name}`), { ...t.server.headers, ...headers }, undefined, show)
    await t.step("read", async () => { for (const name of ["a.txt", "src/a.ts", "caf%C3%A9%201.txt", "page.html", "empty", "dot.png", "100%25.txt", "link.txt", "linked/a.ts"]) await read(name) })
    await t.step("not there or not allowed", async () => { for (const name of ["gone.txt", "src", "leak.txt", "%2E%2E%2Foutside.txt", "100%.txt", "", encodeURIComponent(t.file("a.txt")), "a.txt%00"]) await read(name) })
    await t.step("a part of it", async () => { for (const range of ["bytes=0-2", "bytes=4-", "bytes=-3", "bytes=2-999", "bytes=8-9", "bytes=5-2", "bytes=0-1,3-4", "lines=1-2", "bytes=-0"]) await read("a.txt", { range }) })
    await t.step("only if it changed", async () => {
      const etag = (await read("a.txt")).headers.get("etag")!, date = "Thu, 01 Jan 2026 00:00:00 GMT", before = "Wed, 31 Dec 2025 00:00:00 GMT"
      for (const headers of [{ "if-none-match": etag }, { "if-none-match": `"x", ${etag}` }, { "if-none-match": "*" }, { "if-none-match": '"x"' }, { "if-modified-since": date }, { "if-modified-since": before }, { "if-none-match": '"x"', "if-modified-since": date }, { range: "bytes=0-2", "if-range": etag }, { range: "bytes=0-2", "if-range": '"x"' }, { range: "bytes=0-2", "if-range": date }, { range: "bytes=0-2", "if-range": before }] as Record<string, string>[]) await read("a.txt", headers)
      await read("a.txt", {}, "HEAD")
    })
  }),

  scenario("one message and the changes of a turn", async (t) => {
    const id = await t.session("diff")
    const users = async () => (await t.messages(id)).filter((m) => m.type === "user").map((m) => m.id)
    const diff = (query = "") => t.call("GET", `/api/session/${id}/diff${query}`)
    await t.step("nothing yet", async () => { await diff(); await diff(`?from=${NOTHING}`) })
    await t.step("three turns", async () => { for (const text of ['DO write {"path":"w.txt","content":"new file\\n"}', 'DO edit {"path":"a.txt","oldString":"two","newString":"three"}', "only words"]) { await t.say(id, text); await t.idle(id) } })
    await t.step("a message", async () => {
      const [, assistant] = await t.messages(id)
      await t.call("GET", `/api/session/${id}/message/${(await users())[0]}`); await t.call("GET", `/api/session/${id}/message/${assistant.id}`)
      await t.call("GET", `/api/session/${id}/message/${NOTHING}`); await t.call("GET", `/api/session/${NOBODY}/message/${NOTHING}`)
      const other = await t.session("other"); await t.call("GET", `/api/session/${other}/message/${(await users())[0]}`)
    })
    await t.step("changes", async () => {
      const [one, two, three] = await users()
      await diff(); await diff(`?from=${one}`); await diff(`?from=${two}`); await diff(`?from=${two}&context=0`); await diff(`?from=${one}&to=${two}`); await diff(`?from=${one}&to=${three}`)
    })
    await t.step("ranges that do not fit", async () => {
      const [one, two] = await users()
      await diff(`?from=${two}&to=${one}`); await diff(`?to=${one}`); await diff(`?from=${one}&to=${NOTHING}`); await diff("?context=-1"); await diff("?from=x"); await t.call("GET", `/api/session/${NOBODY}/diff`)
      await diff(`?from=${(await t.messages(id))[1].id}`)
    })
    await t.step("while the turn runs", async () => {
      await t.say(id, 'DO shell {"command":"printf more >> w.txt; sleep 1.5"}'); await t.answer(id, await t.permission(id), "once")
      await t.server.until("the change", () => t.read("w.txt")?.includes("more")); await diff(); await t.idle(id); await diff()
    })
  }),

  scenario("a command of the user", async (t) => {
    const id = await t.session("shell"), url = `/api/session/${id}/shell`
    const over = (n: number) => t.server.until("the command to end", async () => (await t.messages(id)).filter((m) => m.type === "shell" && m.time.completed).length >= n)
    await t.step("run one", async () => { await t.call("POST", url, { command: "echo mine; basename $PWD; echo bad >&2; exit 3" }); await over(1) })
    await t.step("with its own ID, twice", async () => { await t.call("POST", url, { id: NOTHING, command: "echo named" }); await over(2); await t.call("POST", url, { id: NOTHING, command: "echo named" }); await t.quietEvents(500) })
    await t.step("the model is told", async () => { await t.say(id, "what did it say"); await t.idle(id) })
    await t.step("while the model answers", async () => {
      await t.say(id, "DO slow"); await t.streaming(id); await t.call("POST", url, { command: "echo meanwhile" }); await over(3)
      await t.call("POST", `/api/session/${id}/interrupt`); await t.idle(id)
    })
    await t.step("not possible", async () => { await t.call("POST", url, {}); await t.call("POST", `/api/session/${NOBODY}/shell`, { command: "true" }) })
    await t.step("history", () => t.history(id))
  }),

  scenario("environment of a session", async (t) => {
    const id = await t.session("environment"), url = `/api/session/${id}/environment`, other = await t.session("other")
    const show = async (session: string) => { await t.say(session, 'DO shell {"command":"echo ${MARK:-none} ${OTHER:-none} ${HOME:-no home}"}'); await t.idle(session) }
    await t.step("set", async () => { await t.call("PUT", url, { variables: { PATH: process.env.PATH, MARK: "one" } }); await show(id); await show(other) })
    await t.step("replaced as a whole", async () => { await t.call("PUT", url, { variables: { PATH: process.env.PATH, OTHER: "two" } }); await show(id) })
    await t.step("not possible", async () => { await t.call("PUT", url, { variables: { A: 1 } }); await t.call("PUT", url, {}); await t.call("PUT", `/api/session/${NOBODY}/environment`, { variables: {} }) })
    await t.step("after a restart", async () => { await t.server.kill("SIGTERM"); await t.server.start(); await show(id) })
  }, allow),

  scenario("move a running command to the background", async (t) => {
    const id = await t.session("to background"), url = `/api/session/${id}/background`
    const told = (word: string) => t.server.until("the report", async () => (await t.messages(id)).some((m) => m.type === "synthetic" && JSON.stringify(m).includes(word))).then(() => t.idle(id))
    await t.step("nothing runs", async () => { await t.call("POST", url); await t.call("POST", `/api/session/${NOBODY}/background`) })
    await t.step("a command", async () => {
      await t.say(id, 'DO shell {"command":"echo begun; while [ ! -f go ]; do sleep 0.05; done; echo finished-late"}')
      await t.server.until("it to run", async () => (await t.quiet("GET", t.at("/api/shell"))).length && (await t.quiet("GET", `/api/experimental/job?sessionID=${id}`)).length !== undefined)
      await t.quietEvents(400); await t.call("POST", url); await t.idle(id); await t.call("GET", `/api/experimental/job?sessionID=${id}`)
    })
    await t.step("its result comes later", async () => { fs.writeFileSync(t.file("go"), ""); await told("finished-late") })
    await t.step("history", () => t.history(id))
  }, allow),

  scenario("keep a rewind", async (t) => {
    const id = await t.session("keep"), url = `/api/session/${id}/revert`
    const users = async () => (await t.messages(id)).filter((m) => m.type === "user").map((m) => m.id)
    const files = () => t.note("files", { "a.txt": t.read("a.txt"), "w.txt": t.read("w.txt") ?? null })
    await t.step("nothing to keep", async () => { await t.call("POST", `${url}/commit`); await t.call("POST", `/api/session/${NOBODY}/revert/commit`) })
    await t.step("two changes", async () => { for (const text of ["hello", 'DO write {"path":"w.txt","content":"new file"}', 'DO edit {"path":"a.txt","oldString":"two","newString":"three"}']) { await t.say(id, text); await t.idle(id) } })
    await t.step("go back and keep it", async () => { await t.call("POST", `${url}/stage`, { messageID: (await users())[1] }); await t.call("POST", `${url}/commit`); files(); await t.call("GET", `/api/session/${id}`); await t.history(id) })
    await t.step("it cannot be undone", async () => { await t.call("DELETE", url); files() })
    await t.step("go on", async () => { await t.say(id, "again"); await t.idle(id) })
    await t.step("not while busy", async () => {
      await t.call("POST", `${url}/stage`, { messageID: (await users())[0] })
      await t.say(id, 'DO shell {"command":"printf x"}'); const p = await t.permission(id); await t.call("POST", `${url}/commit`); await t.answer(id, p, "once"); await t.idle(id)
    })
  }),

  scenario("open requests of a directory", async (t) => {
    const one = await t.session("one"), two = await t.session("two"), url = "/api/permission/request"
    await t.step("none", () => t.call("GET", t.at(url)))
    await t.step("of two sessions", async () => {
      await t.say(one, 'DO shell {"command":"echo 1"}'); const a = await t.permission(one); await t.say(two, 'DO shell {"command":"echo 2"}'); const b = await t.permission(two)
      await t.call("GET", t.at(url)); await t.call("GET", t.at(url, t.server.root))
      await t.answer(one, a, "once"); await t.idle(one); await t.call("GET", t.at(url)); await t.answer(two, b, "reject"); await t.idle(two); await t.call("GET", t.at(url))
    })
  }),

  scenario("switch a tool server on and off", async (t) => {
    const mcp = "/api/experimental/mcp", id = await t.session("switch")
    const settled = async () => { await t.server.until("no server to be connecting", async () => (await t.quiet("GET", t.at("/api/mcp"))).every((s: any) => s.status.status !== "pending")); await t.quietEvents(400) }
    const both = async () => { await settled(); await t.call("GET", t.at("/api/mcp")); await t.call("GET", t.at("/api/mcp/resource")) }
    await settled()
    await t.step("as configured", both)
    await t.step("off", async () => { await t.call("POST", t.at(`${mcp}/local/disconnect`)); await both(); await t.say(id, 'DO local_add {"a":1,"b":2}'); await t.idle(id) })
    await t.step("on again", async () => { await t.call("POST", t.at(`${mcp}/local/connect`)); await both(); await t.say(id, 'DO local_add {"a":1,"b":2}'); await t.idle(id) })
    await t.step("one that is off in the settings", async () => { await t.call("POST", t.at(`${mcp}/spare/connect`)); await both() })
    await t.step("one that fails", async () => { await t.call("POST", t.at(`${mcp}/broken/connect`)); await both() })
    await t.step("one that does not exist", async () => { await t.call("POST", t.at(`${mcp}/nobody/connect`)); await t.call("POST", t.at(`${mcp}/nobody/disconnect`)) })
  }, () => {
    const command = [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-command.ts")]
    return { mcp: { servers: { local: { type: "local", command }, spare: { type: "local", command, disabled: true }, broken: { type: "local", command: ["false"], disabled: true } } } }
  }),

  scenario("switch a tool server for good", async (t) => {
    const own = "/api/experimental/mcp", global = path.join(t.server.home, "config/thinkite.jsonc"), text = () => fs.readFileSync(global, "utf8")
    const servers = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")).mcp.servers
    const show = async () => {
      const status = async (at: string) => {
        let all: [string, string][] = []
        await t.server.until("no server to be connecting", async () => (all = (await t.quiet("GET", at)).map((s: any) => [s.name, s.status.status])).every(([, status]) => status !== "pending"))
        return all
      }
      const off = (file: string) => Object.entries<any>(servers(file)).map(([name, server]) => [name, server.disabled ?? null])
      t.note("shown", { here: await status(t.at("/api/mcp")), elsewhere: await status(t.at("/api/mcp", t.server.root)), global: off(global), project: off(t.file("thinkite.json")) })
    }
    const turn = (name: string, disabled: boolean) => t.call("PATCH", t.at(`${own}/${name}`), { disabled })
    // The project has a server of its own, and one that hides that of the user.
    const server = { type: "local", command: [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-command.ts")] }
    fs.writeFileSync(global, JSON.stringify({ mcp: { servers: { shared: server, both: server } } }))
    fs.writeFileSync(t.file("thinkite.json"), JSON.stringify({ mcp: { servers: { mine: server, both: server } } }))
    await t.step("all on", show)
    await t.step("one of the user, off everywhere", async () => { await turn("shared", true); await show() })
    await t.step("one of the project", async () => { await turn("mine", true); await show() })
    await t.step("one in both counts where it is used", async () => { await turn("both", true); await show() })
    await t.step("off already", async () => { const before = text(); await turn("shared", true); t.note("same file", before === text()) })
    await t.step("still off after a restart", async () => { await t.server.kill("SIGTERM"); await t.server.start(); await show() })
    await t.step("on again", async () => { await turn("shared", false); await turn("mine", false); await turn("both", false); await show() })
    await t.step("not possible", async () => { await turn("nobody", true); await t.call("PATCH", t.at(`${own}/shared`), {}) })
  }),

  scenario("a provider by its address", async (t) => {
    const asked: string[] = []
    // Has a list of models behind a key, and passes on what is said to the model.
    const relay = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(request) {
      const url = new URL(request.url), key = request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? request.headers.get("authorization")
      asked.push(`${request.method} ${url.pathname}${url.search} ${key}`)
      if (url.pathname.startsWith("/bare")) return new Response("", { status: 404 })
      if (!key?.endsWith("sk-made-up")) return new Response("", { status: 401 })
      if (url.pathname === "/v1beta/models") return Response.json({ models: [{ name: "models/writer", displayName: "Writer", inputTokenLimit: 32000, supportedGenerationMethods: ["generateContent"] }, { name: "models/numbers", supportedGenerationMethods: ["embedContent"] }] })
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "small/one", name: "Small One", context_length: 64000 }, { id: "two", display_name: "Two" }, { id: "deepseek/deepseek-v4-pro" }, { id: "numbers", type: "embedding" }, { nothing: 1 }] })
      return fetch(t.model.url + url.pathname.replace("/v1", ""), { method: "POST", headers: { "content-type": "application/json" }, body: await request.text() })
    } })
    const at = `http://127.0.0.1:${relay.port}`, own = "/api/experimental/provider/custom-relay"
    const save = async (body: object) => { asked.length = 0; const r = await t.server.fetch("PUT", own, body); t.note(JSON.stringify(body).replaceAll(at, "<relay>"), JSON.parse(JSON.stringify([r.status, r.body?.message ?? null, asked]).replaceAll(at, "<relay>"))) }
    const shown = async () => {
      const provider = (await t.quiet("GET", t.at("/api/provider"))).find((p: any) => p.id === "custom-relay")
      const integration = (await t.quiet("GET", t.at("/api/integration"))).find((i: any) => i.id === "custom-relay")
      const models = (await t.quiet("GET", t.at("/api/model"))).filter((m: any) => m.providerID === "custom-relay")
      t.note("shown", { name: provider?.name, package: provider?.package, address: provider?.settings?.baseURL.replace(at, "<relay>"), keys: integration?.connections.length, models: models.map((m: any) => [m.id, m.name, m.limit.context, m.capabilities.input.join(), m.variants.map((v: any) => v.id).join()]) })
      const saved = await t.server.fetch("GET", own); t.note("saved", JSON.parse(JSON.stringify([saved.status, saved.status === 200 ? saved.body : null]).replaceAll(at, "<relay>")))
    }
    try {
      await t.step("mistakes", async () => {
        await save({ name: "Relay", api: "chat-completions", url: "relay.example" }); await save({ name: "Relay", api: "smoke-signals", url: at }); await save({ name: "Relay", api: "chat-completions", url: "http://127.0.0.1:1/v1" })
        await save({ name: "Relay", api: "chat-completions", url: `${at}/v1` }); await save({ name: "Relay", api: "chat-completions", url: `${at}/v1`, key: "wrong" }); await save({ name: "Relay", api: "chat-completions", url: `${at}/bare` }); await shown()
      })
      await t.step("with the models it lists", async () => { await save({ name: "Relay", api: "chat-completions", url: `${at}/v1/`, key: "sk-made-up" }); await shown() })
      await t.step("talk", async () => { asked.length = 0; const s = (await t.server.fetch("POST", "/api/session", { title: "Talk", location: { directory: t.server.project }, model: { providerID: "custom-relay", id: "small/one" } })).body.data; await t.server.fetch("POST", `/api/session/${s.id}/prompt`, { text: "hello relay" }); await t.idle(s.id); t.note("asked", [...new Set(asked)]) })
      await t.step("change it and keep the key", async () => { await save({ name: "My relay", api: "messages", url: `${at}/anthropic`, models: ["two", "unlisted"] }); await shown() })
      await t.step("one that speaks like Google", async () => { await save({ name: "Like Google", api: "generate-content", url: `${at}/v1beta` }); await shown() })
      await t.step("an address without a list", async () => { await save({ name: "Bare", api: "responses", url: `${at}/bare`, models: ["x", "gpt-5.6-luna"] }); await shown() })
      await t.step("remove it", async () => { await t.server.fetch("DELETE", own); await shown(); t.note("file", fs.readFileSync(path.join(t.server.home, "config/thinkite.json"), "utf8").includes("custom-relay")) })
    } finally { relay.stop(true) }
  }),
]
