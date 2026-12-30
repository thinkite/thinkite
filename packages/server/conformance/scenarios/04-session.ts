import fs from "node:fs"
import path from "node:path"
import { scenario, type Context } from "../lib/scenario"
import type { Server } from "../lib/server"

const users = async (t: Context, id: string) => (await t.messages(id)).filter((m) => m.type === "user")
const talk = async (t: Context, id: string, ...texts: string[]) => { for (const text of texts) { await t.say(id, text); await t.idle(id) } }

/** A model that can read little. */
const small = (server: Server, background = false) => ({ compaction: { background }, providers: { fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: server.model.url, apiKey: "x" }, models: { fake: { name: "Fake", capabilities: { tools: true }, limit: { context: 40000, output: 8000 } } } } } })

export default [
  scenario("rewind", async (t) => {
    const id = await t.session("rewind")
    const files = () => t.note("files", { "a.txt": t.read("a.txt"), "w.txt": t.read("w.txt") ?? null })
    await t.step("two changes", () => talk(t, id, "first", 'DO write {"path":"w.txt","content":"new file"}', 'DO edit {"path":"a.txt","oldString":"two","newString":"three"}'))
    await t.step("back to before both", async () => { await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: (await users(t, id))[1].id }); files(); await t.call("GET", `/api/session/${id}`) })
    await t.step("undo that", async () => { await t.call("DELETE", `/api/session/${id}/revert`); files() })
    await t.step("undo it again", () => t.call("DELETE", `/api/session/${id}/revert`))
    await t.step("back before the second only", async () => { await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: (await users(t, id))[2].id }); files() })
    await t.step("go on from there", async () => { await talk(t, id, "something else"); files(); await t.history(id) })
    await t.step("not while busy", async () => {
      await t.say(id, 'DO shell {"command":"printf x"}'); const p = await t.permission(id)
      await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: (await users(t, id))[0].id })
      await t.answer(id, p, "once"); await t.idle(id)
    })
    await t.step("a message that does not exist", () => t.call("POST", `/api/session/${id}/revert/stage`, { messageID: `msg_${"0".repeat(12)}${"a".repeat(14)}` }))
  }),

  scenario("fork", async (t) => {
    const id = await t.session("original")
    await talk(t, id, "one", "two")
    await t.step("a copy of everything", async () => { const f = (await t.call("POST", `/api/session/${id}/fork`, {})).body.data; await t.history(f.id) })
    await t.step("a copy up to a message", async () => { const f = (await t.call("POST", `/api/session/${id}/fork`, { before: (await users(t, id))[1].id })).body.data; await t.history(f.id); await talk(t, f.id, "another way") })
    await t.step("the original is unchanged", () => t.history(id))
  }),

  scenario("compact", async (t) => {
    const id = await t.session("compact")
    await talk(t, id, "one", "two")
    await t.step("summarise", async () => { await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id) })
    await t.step("the next request starts from the summary", async () => { await talk(t, id, "three"); await t.history(id); await t.call("GET", `/api/session/${id}/context`) })
  }),

  scenario("compact by itself", async (t) => {
    const id = await t.session("long")
    // Each message seems to have 3000 tokens, so only a few of them fit.
    t.server.model.size = (body) => body.messages.length * 3000
    await t.step("until it no longer fits", () => talk(t, id, "one", "two", 'DO read {"path":"a.txt"}', "three", "four"))
    await t.step("what is left", () => t.history(id))
  }, (server) => small(server)),

  // The summary is there before it is needed. Its text is not told while it is written, only its cost.
  scenario("compact ahead of time", async (t) => {
    const id = await t.session("ahead")
    const written = (count: number) => t.server.until("the summary", () => t.server.model.asked.filter((a) => a.last.includes("<template>") && a.done).length === count)
    const billed = (count: number) => t.server.until("its bill", () => t.server.events.filter((e) => e.type === "session.usage.updated" && e.data?.sessionID === id).length >= count)
    t.server.model.size = (body) => body.messages.length * 3000; t.server.model.summary = 600
    await t.step("nothing to do yet", () => talk(t, id, "one", "two"))
    await t.step("written while it rests", async () => { await talk(t, id, "three"); await written(1); await billed(4) })
    await t.step("and used once it is full", async () => { await talk(t, id, "four", "five"); await t.history(id) })
  }, (server) => small(server, true)),

  scenario("stop a summary ahead of time", async (t) => {
    const id = await t.session("ahead"), summary = () => t.server.model.asked.find((a) => a.last.includes("<template>"))
    t.server.model.size = (body) => body.messages.length * 3000; t.server.model.summary = 20_000
    await talk(t, id, "one", "two", "three"); await t.server.until("the summary to begin", () => !!summary())
    await t.step("nobody writes it any more", async () => { await t.call("POST", `/api/session/${id}/interrupt`); await t.server.until("its end", () => summary()!.aborted) })
  }, (server) => small(server, true)),

  scenario("a summary beside other work", async (t) => {
    const id = await t.session("beside")
    await talk(t, id, "one", 'DO subagent {"agent":"general","description":"Say hi","prompt":"hi"}')
    await t.server.until("the report", async () => (await t.messages(id)).some((m) => m.type === "synthetic")); await t.idle(id)
    await talk(t, id, 'DO shell {"command":"sleep 300","background":true}')
    await t.step("names what still goes on", async () => { await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id); await talk(t, id, "go on"); await t.history(id) })
    await t.step("and says so to the next summary", async () => { await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id) })
  }, () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })),

  scenario("go back after a summary ahead of time", async (t) => {
    const id = await t.session("ahead")
    t.server.model.size = (body) => body.messages.length * 3000
    await talk(t, id, "one", "two", "three")
    await t.server.until("the summary", () => t.server.model.asked.some((a) => a.last.includes("<template>") && a.done)); await t.quietEvents()
    await t.step("what it covered is gone", async () => {
      await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: (await users(t, id))[1].id })
      await talk(t, id, "another way"); await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id); await t.history(id)
    })
  }, (server) => small(server, true)),

  scenario("compact when the provider refuses", async (t) => {
    const id = await t.session("refused")
    const count = (body: { messages: unknown[] }) => body.messages.length
    await talk(t, id, "one", "two")
    await t.step("too long once", async () => { t.server.model.refuses = (body) => count(body) > 5; await talk(t, id, "three"); await t.history(id) })
    await t.step("the summary is too long as well", async () => {
      let left = 2
      t.server.model.refuses = (body) => count(body) > 3 || (JSON.stringify(body.messages.at(-1)).includes("<template>") && left-- > 0)
      await talk(t, id, "four"); await t.history(id)
    })
    await t.step("whatever is left out", async () => { t.server.model.refuses = () => true; await talk(t, id, "five"); await t.history(id) })
  }),

  scenario("name, archive, view", async (t) => {
    const id = await t.session("before")
    await talk(t, id, "one")
    await t.step("rename", () => t.call("PATCH", `/api/session/${id}`, { title: "after" }))
    await t.step("archive", async () => { await t.call("PATCH", `/api/session/${id}`, { archived: true }); await t.call("GET", `/api/session/${id}`) })
    await t.step("bring back", async () => { await t.call("PATCH", `/api/session/${id}`, { archived: false }); await t.call("GET", `/api/session/${id}`) })
    await t.step("viewed", async () => { const s = await t.quiet("GET", `/api/session/${id}`); await t.call("POST", `/api/session/${id}/view`, { idle: s.time.idle ?? s.time.updated }); await t.call("GET", `/api/session/${id}`) })
  }),

  scenario("switch model and agent", async (t) => {
    const id = await t.session("switch")
    await talk(t, id, "one")
    await t.step("another model", async () => { await t.call("POST", `/api/session/${id}/model`, { model: { providerID: "fake", id: "other" } }); await talk(t, id, "two") })
    await t.step("the plan agent", async () => { await t.call("POST", `/api/session/${id}/agent`, { agent: "plan" }); await talk(t, id, 'DO write {"path":"plan.txt","content":"x"}'); t.note("plan.txt", t.read("plan.txt")) })
    await t.step("back to build", async () => { await t.call("POST", `/api/session/${id}/agent`, { agent: "build" }); await talk(t, id, "three"); await t.history(id) })
    await t.step("a model that does not exist", async () => { await t.call("POST", `/api/session/${id}/model`, { model: { providerID: "fake", id: "nothing" } }); await talk(t, id, "four") })
  }),

  scenario("move to another directory", async (t) => {
    const other = path.join(t.server.root, "other"); fs.mkdirSync(other); fs.writeFileSync(path.join(other, "b.txt"), "elsewhere\n")
    const id = await t.session("move")
    await talk(t, id, "one"); await t.server.ready(other); await t.quietEvents()
    await t.step("move", async () => { await t.call("POST", `/api/session/${id}/move`, { directory: other }); await t.call("GET", `/api/session/${id}`) })
    await t.step("tools work there", async () => { await talk(t, id, 'DO read {"path":"b.txt"}'); await t.history(id) })
    await t.step("a directory that does not exist", () => t.call("POST", `/api/session/${id}/move`, { directory: "/no/such/directory" }))
  }),

  scenario("other ways to talk", async (t) => {
    const id = await t.session("input")
    await talk(t, id, "one")
    await t.step("a slash command", async () => { await t.call("POST", `/api/session/${id}/command`, { name: "hello", text: "Ada and Bob" }); await t.idle(id) })
    await t.step("a note from the app", async () => { await t.call("POST", `/api/session/${id}/synthetic`, { text: "the page was reloaded" }); await t.idle(id) })
    await t.step("a note that does not wake it", async () => { await t.call("POST", `/api/session/${id}/synthetic`, { text: "for later", resume: false }); await t.idle(id) })
    await t.step("instructions", async () => {
      const url = `/api/experimental/session/${id}/instructions/entries`
      await t.call("PUT", `${url}/app`, { value: "Be brief" }); await t.call("GET", url); await talk(t, id, "two")
      await t.call("DELETE", `${url}/app`); await t.call("GET", url); await talk(t, id, "three")
    })
    await t.step("ask once, keep nothing", async () => { const n = (await t.messages(id)).length; await t.call("POST", `/api/session/${id}/generate`, { prompt: "say one word" }); t.note("messages added", (await t.messages(id)).length - n) })
    await t.step("a skill", async () => { await t.say(id, 'DO skill {"id":"greeting"}'); await t.idle(id) })
    await t.step("history", () => t.history(id))
  }, (s) => {
    for (const [file, text] of [["command/hello.md", "---\ndescription: Say hello\n---\nSay hello to $ARGUMENTS, first $1."], ["skill/greeting/SKILL.md", "---\nname: greeting\ndescription: How to greet people\n---\nAlways wave."]] as const) {
      const at = path.join(s.home, "config", file); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text)
    }
    fs.writeFileSync(path.join(s.project, "AGENTS.md"), "Always answer in English.\n")
    return {}
  }),

  scenario("delete", async (t) => {
    const id = await t.session("gone")
    await t.step("with a file, a command and a subagent", async () => {
      await t.run(id, 'DO shell {"command":"printf x"}'); await t.say(id, 'DO subagent {"agent":"general","description":"Say hi","prompt":"DO later hi"}')
      await t.server.until("the report", async () => (await t.messages(id)).some((m) => m.type === "synthetic")); await t.idle(id)
    })
    await t.step("delete", async () => { await t.call("DELETE", `/api/session/${id}`); await t.call("GET", `/api/session/${id}`); await t.call("DELETE", `/api/session/${id}`) })
    const busy = await t.session("busy")
    await t.run(busy, 'DO shell {"command":"sleep 300","background":true}'); await t.quietEvents()
    await t.step("delete while a permission waits", async () => {
      await t.say(busy, 'DO shell {"command":"printf y"}'); await t.permission(busy); await t.call("DELETE", `/api/session/${busy}`)
      await t.server.until("its command to end", () => t.server.events.some((e) => e.type === "shell.exited" || e.type === "shell.deleted"))
      t.note("commands left", (await t.quiet("GET", t.at("/api/shell"))).length)
    })
  }),
]
