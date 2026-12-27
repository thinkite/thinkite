// What a server can do before it can talk to a model: login, settings, the event feed, and sessions as records.
import fs from "node:fs"
import path from "node:path"
import { bare, type Context } from "../lib/scenario"
import { sleep } from "../lib/server"

const id = (n: number) => `ses_${"0".repeat(11)}${n}${"a".repeat(14)}`
const enc = encodeURIComponent
/** Sessions are listed by the time they were changed, so changes need different milliseconds. */
const pause = () => sleep(5)
const make = async (t: Context, title: string, extra: object = {}) => { const s = await t.session(title, extra); await pause(); return s }
const titles = async (t: Context, what: string, query: string) => {
  const page = (await t.server.fetch("GET", `/api/session?${query}`)).body
  t.note(what, page.data?.map((s: any) => s.title) ?? page)
  return page.cursor ?? {}
}

export default [
  bare("login and headers", async (t) => {
    const ok = t.server.headers.authorization
    const show = ["www-authenticate", "content-type"]
    await t.step("who may come in", async () => {
      await t.plain("with the password", "GET", "/api/session/active", { authorization: ok }, undefined, show)
      await t.plain("without", "GET", "/api/session/active", {}, undefined, show)
      await t.plain("another user name", "GET", "/api/session/active", { authorization: `Basic ${btoa("someone:check")}` }, undefined, show)
      await t.plain("not base64", "GET", "/api/session/active", { authorization: "Basic ???" }, undefined, show)
      await t.plain("lower-case scheme", "GET", "/api/session/active", { authorization: ok.replace("Basic", "basic") })
      await t.plain("in the address", "GET", `/api/session/active?auth_token=${enc(btoa("opencode:check"))}`)
      await t.plain("wrong in the address wins over the header", "GET", `/api/session/active?auth_token=${enc(btoa("opencode:nope"))}`, { authorization: ok })
      await t.plain("a web page's own request gets no prompt", "GET", "/api/session/active", { "sec-fetch-mode": "cors" }, undefined, show)
      await t.plain("an unknown path needs the password too", "GET", "/api/nothing", {}, undefined, show)
      await t.plain("an unknown path", "GET", "/api/nothing", { authorization: ok }, undefined, show)
      await t.plain("another method", "PUT", "/api/session", { authorization: ok }, undefined, show)
    })
    await t.step("other sites", async () => {
      const from = (origin: string) => ({ authorization: ok, origin, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })
      const cors = ["access-control-allow-origin", "access-control-expose-headers", "vary"]
      await t.plain("a foreign page", "GET", "/api/session/active", from("https://example.com"), undefined, cors)
      await t.plain("a page on this computer", "GET", "/api/session/active", from("http://localhost:3000"), undefined, cors)
      await t.plain("following a link", "GET", "/api/session/active", { authorization: ok, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" })
      await t.plain("asking first", "OPTIONS", "/api/session", { origin: "http://localhost:3000", "access-control-request-method": "POST", "access-control-request-headers": "content-type" }, undefined, [...cors, "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age"])
    })
    await t.step("unchanged lists are not sent again", async () => {
      const url = t.at("/api/config"), show = ["cache-control", "vary"]
      const first = await fetch(t.server.base + url, { headers: { authorization: ok } })
      const tag = first.headers.get("etag") ?? ""
      t.note("tag", tag.replace(/"[\w-]{43}"/, '"<hash>"'))
      await t.plain("same tag", "GET", url, { authorization: ok, "if-none-match": tag }, undefined, show)
      t.note("other tag", (await fetch(t.server.base + url, { headers: { authorization: ok, "if-none-match": '"x"' } })).status)
    })
    await t.step("the event feed", async () => {
      const stop = new AbortController()
      const reply = await fetch(`${t.server.base}/api/event?types=session.renamed`, { headers: { authorization: ok }, signal: stop.signal })
      t.note("headers", Object.fromEntries(["content-type", "cache-control", "x-accel-buffering", "x-content-type-options"].map((h) => [h, reply.headers.get(h)])))
      const reader = reply.body!.getReader()
      let text = ""
      const read = async (until: string) => { while (!text.includes(until)) text += new TextDecoder().decode((await reader.read()).value) }
      await read("\n\n")
      const s = await t.session("before")
      await t.call("PATCH", `/api/session/${s}`, { title: "after" })
      await read("session.renamed")
      await read("}\n\n")
      t.note("only the wanted kinds", text.split("\n\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(6))).map((e) => [e.type, Object.keys(e)]))
      stop.abort()
    })
    await t.step("information", () => t.call("GET", "/api/info"))
  }),

  bare("create a session", async (t) => {
    const post = (body: unknown) => t.call("POST", "/api/session", body)
    const model = { providerID: "fake", id: "fake", variant: "high" }
    await t.step("nothing given", () => post({}))
    await t.step("everything given", () => post({ id: id(1), title: "all", agent: "build", model, location: { directory: t.project }, metadata: { a: 1, b: { c: [true, null] } }, permissions: [{ action: "shell", resource: "*", effect: "deny" }] }))
    await t.step("the same ID again", () => post({ id: id(1), title: "other", location: { directory: t.project } }))
    await t.step("a child takes over place, notes and rules", () => post({ parentID: id(1) }))
    await t.step("a child with its own", () => post({ parentID: id(1), metadata: {}, permissions: [] }))
    await t.step("no such parent", () => post({ parentID: id(9) }))
    await t.step("unknown fields are left out", () => post({ id: id(2), color: "red", location: { directory: t.project, workspaceID: "wrk_1" } }))
    await t.step("paths are cleaned", () => post({ id: id(3), location: { directory: `${t.project}/./x/../` } }))
    await t.step("read", async () => { await t.call("GET", `/api/session/${id(1)}`); await t.call("GET", "/api/session/active") })
    await t.step("bodies that do not fit", async () => {
      for (const body of [[], "x", { id: "abc" }, { id: 5 }, { title: 5 }, { title: null }, { model: "fake/fake" }, { model: { id: "fake" } }, { model: { id: 1, providerID: 2 } }, { location: {} }, { metadata: [] }, { metadata: "x" }, { permissions: {} }, { permissions: [{ action: "a", resource: "b" }] }, { permissions: [{ action: "a", resource: "b", effect: "maybe" }] }, { parentID: "x" }, { agent: 1 }]) await post(body)
      const headers = { ...t.server.headers, "content-type": "application/json" }
      await t.plain("broken JSON", "POST", "/api/session", headers, "{")
      await t.plain("no body", "POST", "/api/session", headers)
      await t.plain("another content type", "POST", "/api/session", { ...t.server.headers, "content-type": "text/plain" }, "{}")
    })
  }),

  bare("change a session", async (t) => {
    const s = await make(t, "one"), url = `/api/session/${s}`
    const patch = (body: unknown, at = url) => t.call("PATCH", at, body)
    const look = () => t.call("GET", url)
    await t.step("name", async () => { await patch({ title: "two" }); await patch({ title: "two" }); await look() })
    await t.step("notes and rules", async () => { await patch({ metadata: { k: "v" } }); await patch({ permissions: [{ action: "read", resource: "*.env", effect: "ask" }] }); await look() })
    await t.step("several at once", async () => { await patch({ archived: true, metadata: {}, title: "three", permissions: [] }); await look() })
    await t.step("archive twice, and back twice", async () => { for (const archived of [true, false, false]) await patch({ archived }); await look() })
    await t.step("nothing", async () => { await patch({}); await look() })
    await t.step("agent", async () => { for (const agent of ["plan", "plan", "build"]) await t.call("POST", `${url}/agent`, { agent }); await look() })
    await t.step("model", async () => {
      for (const model of [{ providerID: "fake", id: "fake" }, { providerID: "fake", id: "fake", variant: "default" }, { providerID: "fake", id: "other", variant: "low" }, { providerID: "fake", id: "other" }]) await t.call("POST", `${url}/model`, { model })
      await look()
    })
    await t.step("seen, before there is anything to see", async () => { await t.call("POST", `${url}/view`, { idle: 5 }); await look() })
    await t.step("bodies that do not fit", async () => {
      for (const body of [{ title: 1 }, { archived: "yes" }, { archived: null }, { metadata: 1 }, { permissions: [1] }, []]) await patch(body)
      for (const [what, body] of [["agent", {}], ["agent", { agent: 1 }], ["model", {}], ["model", { model: {} }], ["view", {}], ["view", { idle: "x" }], ["view", { idle: 1.5 }]] as const) await t.call("POST", `${url}/${what}`, body)
    })
    await t.step("a session that does not exist", async () => {
      const none = `/api/session/${id(7)}`
      await patch({ title: "x" }, none); await patch({}, none)
      await t.call("POST", `${none}/agent`, { agent: "a" }); await t.call("POST", `${none}/model`, { model: { providerID: "fake", id: "fake" } }); await t.call("POST", `${none}/view`, { idle: 1 })
      await t.call("GET", none); await t.call("DELETE", none)
      await t.call("GET", "/api/session/nope"); await t.call("DELETE", "/api/session/nope"); await patch({ title: 5 }, "/api/session/nope")
    })
  }),

  bare("delete sessions", async (t) => {
    const parent = await make(t, "parent"), child = await make(t, "child", { parentID: parent, location: undefined })
    await make(t, "grandchild", { parentID: child, location: undefined })
    const other = await make(t, "other")
    await t.step("a session goes with its children", async () => { await t.call("DELETE", `/api/session/${parent}`); await t.call("GET", `/api/session/${child}`); await titles(t, "left", "order=asc") })
    await t.step("twice", () => t.call("DELETE", `/api/session/${parent}`))
    await t.step("the ID may be used again", async () => { await t.call("POST", "/api/session", { id: parent, title: "again" }); await t.call("GET", `/api/session/${other}`) })
  }),

  bare("find sessions", async (t) => {
    const sub = path.join(t.project, "sub"); fs.mkdirSync(sub)
    const a = await make(t, "Alpha one"); await make(t, "beta 100%"); await make(t, "BETA_two", { location: { directory: sub } })
    await make(t, "child", { parentID: a, location: undefined }); const z = await make(t, "Ärger [x]*")
    await t.call("PATCH", `/api/session/${z}`, { archived: true })
    const project = (await t.quiet("GET", `/api/session/${a}`)).projectID, here = `directory=${enc(t.project)}`
    await t.step("filters", async () => {
      for (const q of ["", "order=asc", here, `directory=${enc(sub)}`, "directory=/nowhere", `project=${project}`, `project=${project}&subpath=sub`, `project=${project}&subpath=`, "project=none", "subpath=sub", "parentID=null", `parentID=${a}`, "archived=true", "archived=false", "unknown=1"]) await titles(t, q.replace(project, "<project>"), q)
    })
    await t.step("search", async () => {
      for (const word of ["beta", "ALPHA", "one", "0%", "a_t", "[x]", "]*", "ärger", "nothing", ""]) await titles(t, word, `order=asc&search=${enc(word)}`)
    })
    await t.step("page by page", async () => {
      for (const order of ["desc", "asc"]) {
        const first = await titles(t, `${order}, first two`, `limit=2&order=${order}&archived=false`)
        const second = await titles(t, "next", `limit=2&cursor=${first.next}`)
        await titles(t, "next, other filters are ignored", `limit=2&cursor=${second.next}&archived=true&order=desc`)
        const back = await titles(t, "back", `limit=2&cursor=${second.previous}`)
        t.note("before the first", (await titles(t, "back again", `limit=2&cursor=${back.previous}`)))
        t.note("what a cursor holds", JSON.parse(Buffer.from(second.next, "base64url").toString()))
      }
    })
    await t.step("questions that do not fit", async () => {
      for (const q of ["limit=0", "limit=-1", "limit=1.5", "limit=x", "limit=", "order=up", "archived=yes", "parentID=x", "cursor=x", `cursor=${btoa("{}")}`, "limit=2&limit=3"]) await t.call("GET", `/api/session?${q}`)
    })
  }),

  bare("projects", async (t) => {
    const make = (name: string) => { const d = path.join(t.server.root, name); fs.mkdirSync(d, { recursive: true }); return d }
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } })
    const at = (title: string, directory: string) => t.call("POST", "/api/session", { title, location: { directory } })
    await t.step("a folder inside the project", () => at("inside", make("project/deep/er")))
    await t.step("a folder without git", async () => { const d = make("loose"); await at("loose", d); await at("loose again", d) })
    await t.step("an empty repository", async () => { const d = make("empty"); git(d, "init", "-q"); await at("empty", d) })
    await t.step("a repository with an address", async () => {
      for (const [name, url] of [["r1", "https://user@GitHub.com/me/thing.git"], ["r2", "git@github.com:me/thing.git"], ["r3", "ssh://git@github.com/me/other/"]] as const) { const d = make(name); git(d, "init", "-q"); git(d, "remote", "add", "origin", url); await at(name, d) }
    })
    await t.step("a second working copy", async () => { git(t.project, "worktree", "add", "-q", "../copy", "-b", "copy"); await at("copy", path.join(t.server.root, "copy")) })
    await t.step("through a link", async () => { fs.symlinkSync(t.project, path.join(t.server.root, "link")); await at("link", path.join(t.server.root, "link")) })
    await t.step("a folder that is not there", () => at("gone", path.join(t.server.root, "gone")))
    await t.step("a parent whose folder is gone", async () => {
      const d = make("soon-gone"), parent = (await at("parent", d)).body.data.id
      fs.rmSync(d, { recursive: true }); await t.call("POST", "/api/session", { parentID: parent })
    })
    await t.step("settings of a folder that is not there", () => t.call("GET", t.at("/api/config", "/no/such/directory")))
  }),

  bare("settings files", async (t) => {
    const show = (directory = t.project) => t.call("GET", t.at("/api/config", directory))
    const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(t.file(name)), { recursive: true }); fs.writeFileSync(t.file(name), text) }
    const until = async (word: string, there = true) => { await t.server.until(`${word} in the settings`, async () => JSON.stringify((await t.server.fetch("GET", t.at("/api/config"))).body).includes(word) === there) }
    await t.step("only the user's", () => show())
    // The original may miss a file written before it watches the folder.
    await sleep(500)
    await t.step("the project's own, with comments", async () => {
      await t.notice("config.updated", async () => write("thinkite.jsonc", '{\n  // a comment\n  "shell": "/bin/bash", /* another */\n  "username": "me",\n}\n'))
      await until("/bin/bash"); await show()
    })
    await t.step("a hidden folder, and values from elsewhere", async () => {
      write("secret.txt", "from a \"file\"\n")
      write(".thinkite/thinkite.json", JSON.stringify({ username: "{file:../secret.txt}", timezone: "{env:LANG}", default_agent: "{env:NOT_SET}", instructions: ["{file:none.txt}"] }))
      await until("en_US"); await show()
    })
    await t.step("a file that is broken is left out", async () => { write("thinkite.jsonc", '{ "shell": '); await until("/bin/bash", false); await show() })
    await t.step("a field that does not fit is left out", async () => { write("thinkite.jsonc", '{ "shell": 5, "snapshots": false, "nonsense": 1 }'); await until("snapshots"); await show() })
    await t.step("seen from a folder below", async () => { fs.mkdirSync(t.file("a/b"), { recursive: true }); await show(t.file("a/b")) })
    await t.step("without a place", () => t.call("GET", "/api/config"))
    const mine = path.join(t.server.home, "config/thinkite.json")
    await t.step("change the user's file", async () => {
      fs.writeFileSync(mine, '{\n  // keep me\n  "username": "you"\n}\n')
      for (const body of [{ shell: "/bin/sh" }, { agents: { build: { model: "fake/other#high" } } }, { agents: { build: { model: null } } }, { experimental: { mcp_apps: true } }, { experimental: { mcp_apps: null }, shell: null }, {}]) { await t.call("PATCH", "/api/experimental/config", body); t.note("file", fs.readFileSync(mine, "utf8").replace(/\{\s+\}/g, "{}")) }
      for (const body of [{ shell: 5 }, { agents: { build: { model: "nomodel" } } }, { agents: [] }, { experimental: { mcp_apps: "x" } }]) await t.call("PATCH", "/api/experimental/config", body)
    })
  }),

  bare("restart", async (t) => {
    const one = await make(t, "one"), two = await make(t, "two")
    await t.call("PATCH", `/api/session/${one}`, { archived: true })
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      await t.server.kill(signal); await t.server.start()
      await t.step(`after ${signal}`, async () => { await t.call("GET", `/api/session?limit=5`); await t.call("PATCH", `/api/session/${two}`, { title: `two ${signal}` }) })
    }
  }),
]
