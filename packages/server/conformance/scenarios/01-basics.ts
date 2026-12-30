import fs from "node:fs"
import path from "node:path"
import { scenario } from "../lib/scenario"

export default [
  scenario("text reply", async (t) => {
    let id = ""
    await t.step("create a session", async () => { id = await t.session("text") })
    await t.step("say hello", async () => { await t.say(id, "hello there"); await t.idle(id) })
    await t.step("read it back", async () => {
      await t.history(id)
      await t.call("GET", `/api/session/${id}`)
      await t.call("GET", `/api/session/${id}/context`)
      await t.call("GET", "/api/session/active")
    })
  }),

  scenario("model request", async (t) => {
    await t.step("everything one request holds", async () => {
      const id = await t.session("request")
      await t.say(id, "hello there")
      await t.idle(id)
      const { messages, tools, ...settings } = t.model.asked.at(-1)!.body
      t.note("settings", settings)
      t.note("messages", messages)
      t.note("tools", tools)
    })
  }),

  scenario("title for a new session", async (t) => {
    await t.step("first message of a session without a title", async () => {
      const id = await t.session(undefined, { title: undefined })
      await t.say(id, "please fix the login page")
      await t.idle(id)
      await t.server.until("the title", async () => (await t.quiet("GET", `/api/session/${id}`)).title === "A title")
      await t.call("GET", `/api/session/${id}`)
    })
  }),

  scenario("file tools", async (t) => {
    const id = await t.session("files")
    await t.step("read", async () => { await t.say(id, 'DO read {"path":"a.txt"}'); await t.idle(id) })
    await t.step("read a missing file", async () => { await t.say(id, 'DO read {"path":"missing.txt"}'); await t.idle(id) })
    await t.step("write", async () => { await t.say(id, 'DO write {"path":"w.txt","content":"new file\\n"}'); await t.idle(id); t.note("w.txt", t.read("w.txt")) })
    await t.step("edit", async () => { await t.say(id, 'DO edit {"path":"a.txt","oldString":"two","newString":"three"}'); await t.idle(id); t.note("a.txt", t.read("a.txt")) })
    await t.step("edit text that is not there", async () => { await t.say(id, 'DO edit {"path":"a.txt","oldString":"nowhere","newString":"x"}'); await t.idle(id); t.note("a.txt", t.read("a.txt")) })
    await t.step("glob", async () => { await t.say(id, 'DO glob {"pattern":"*.txt"}'); await t.idle(id) })
    await t.step("grep", async () => { await t.say(id, 'DO grep {"pattern":"three"}'); await t.idle(id) })
    await t.step("a tool that does not exist", async () => { await t.say(id, "DO nonsense {}"); await t.idle(id) })
    await t.step("wrong arguments", async () => { await t.say(id, 'DO read {"wrong":1}'); await t.idle(id) })
    await t.step("read outside the project", async () => { fs.writeFileSync(path.join(t.server.root, "outside.txt"), "outside\n"); await t.say(id, `DO read ${JSON.stringify({ path: path.join(t.server.root, "outside.txt") })}`); await t.idle(id) })
    await t.step("history", () => t.history(id))
  }),

  scenario("attachments that a model cannot take", async (t) => {
    const bytes = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    fs.writeFileSync(t.file("dot.png"), Buffer.from(bytes, "base64")); fs.writeFileSync(t.file("page.pdf"), "%PDF-1.4\n%nothing\n")
    const id = await t.session("blind", { model: { providerID: "fake", id: "blind" } })
    const look = async () => { await t.say(id, "look", { files: [{ uri: `data:image/png;base64,${bytes}`, name: "a.png" }, { uri: `file://${t.file("page.pdf")}`, name: "page.pdf" }] }); await t.idle(id) }
    await t.step("only text", look)
    await t.step("only pictures", async () => { await t.call("POST", `/api/session/${id}/model`, { model: { providerID: "fake", id: "eyes" } }); await look() })
    // The Rust SDK leaves out the name of a picture that a tool returned, so only the model without eyes gets one.
    await t.step("a tool returns a picture", async () => { await t.call("POST", `/api/session/${id}/model`, { model: { providerID: "fake", id: "blind" } }); await t.say(id, 'DO read {"path":"dot.png"}'); await t.idle(id) })
  }, (server) => {
    const model = (...input: string[]) => ({ capabilities: { tools: true, input, output: ["text"] }, limit: { context: 100000, output: 8000 } })
    return { providers: { fake: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: server.model.url, apiKey: "x" }, models: { fake: model("text"), blind: model("text"), eyes: model("text", "image") } } } }
  }),

  scenario("attachments", async (t) => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    const id = await t.session("attachments")
    await t.step("an image", async () => { await t.say(id, "look at this", { files: [{ uri: png, name: "a.png" }] }); await t.idle(id) })
    await t.step("a project file", async () => { await t.say(id, "and this", { files: [{ uri: `file://${t.file("a.txt")}`, name: "a.txt" }] }); await t.idle(id) })
    await t.step("a file that is missing", () => t.say(id, "and that", { files: [{ uri: `file://${t.file("nope.txt")}`, name: "nope.txt" }] }))
    await t.step("history", async () => { await t.idle(id); await t.history(id) })
  }),

  scenario("lists", async (t) => {
    const at = (name: string) => t.call("GET", t.at(`/api/${name}`))
    await t.step("what the server offers", async () => {
      await t.call("GET", "/api/info")
      for (const name of ["agent", "command", "model/default", "config", "mcp", "websearch/provider"]) await at(name)
      const sorted = (list: any[], pick: (x: any) => unknown) => list.map(pick).sort()
      const skills = await t.quiet("GET", t.at("/api/skill"))
      // One of them describes the program itself.
      t.note("skills", skills.map((s: any) => (["report", "thinkite"].includes(s.id) ? { ...s, content: "<its text>" } : s)))
      // The parts of the original are plugins of its own, which says nothing about others.
      t.note("plugins", sorted(await t.quiet("GET", t.at("/api/plugin")), (p) => p.id).filter((id) => !String(id).startsWith("opencode")))
      t.note("models", sorted(await t.quiet("GET", t.at("/api/model")), (m) => `${m.providerID}/${m.id}`).filter((m) => String(m).startsWith("fake")))
      // Logins in the browser are only compared for tool servers.
      const others = ["bifrost", "claude-agent", "elevenlabs", "fake", "github-copilot", "google-ai-plan", "klingai", "kong", "litellm", "openai-chatgpt", "openai-codex", "portkey"]
      const known = (await t.quiet("GET", t.at("/api/integration"))).filter((i: any) => !others.includes(i.id))
      t.note("integrations", sorted(known, (i) => `${i.id}: ${(i.methods ?? []).filter((m: any) => m.type !== "oauth").map((m: any) => m.type).join(" ")}`))
      const special = ["opencode-go"]
      t.note("special integrations", known.filter((i: any) => special.includes(i.id)).map((i: any) => ({ ...i, methods: i.methods.filter((m: any) => m.type !== "oauth") })))
      t.note("a model", (await t.quiet("GET", t.at("/api/model"))).find((m: any) => m.providerID === "fake"))
      t.note("a provider", (await t.quiet("GET", t.at("/api/provider"))).find((p: any) => p.id === "fake"))
      const shells = await t.quiet("GET", t.at("/api/config/shell"))
      t.note("shells have", Object.keys((Array.isArray(shells) ? shells : [shells])[0] ?? {}).sort())
    })
    await t.step("one of each", async () => {
      await at("agent/build")
      await at("agent/nobody")
      await at("provider/fake")
      await at("provider/nobody")
      await at("integration/deepseek")
      await at("integration/nobody")
    })
  }),

  scenario("session list", async (t) => {
    const ids: string[] = []
    await t.step("three sessions, one archived", async () => {
      for (const title of ["first", "second", "third"]) ids.push(await t.session(title))
      await t.call("PATCH", `/api/session/${ids[1]}`, { archived: true })
    })
    const where = `directory=${encodeURIComponent(t.project)}`
    await t.step("list", async () => {
      await t.call("GET", `/api/session?${where}&order=desc&limit=10`)
      await t.call("GET", `/api/session?${where}&order=desc&limit=10&archived=false`)
      await t.call("GET", `/api/session?${where}&order=asc&limit=10&search=thi`)
    })
    await t.step("page by page", async () => {
      const first = await t.call("GET", `/api/session?${where}&order=desc&limit=2`)
      const next = first.body.cursor.next
      const { body } = await t.server.fetch("GET", `/api/session?${where}&limit=2&cursor=${encodeURIComponent(next)}`)
      t.note("second page", body.data)
    })
    await t.step("messages page by page", async () => {
      for (const text of ["one", "two"]) { await t.say(ids[0]!, text); await t.idle(ids[0]!) }
      const first = await t.server.fetch("GET", `/api/session/${ids[0]}/message?order=desc&limit=3`)
      t.note("newest three", first.body.data)
      const next = await t.server.fetch("GET", `/api/session/${ids[0]}/message?limit=3&cursor=${encodeURIComponent(first.body.cursor.next)}`)
      t.note("three before those", next.body.data)
      await t.call("GET", `/api/session/${ids[0]}/message?order=asc&type=user`)
    })
  }),

  scenario("bad requests", async (t) => {
    const missing = `ses_${"0".repeat(12)}${"a".repeat(14)}`
    const id = await t.session("errors")
    await t.step("a session that does not exist", async () => {
      await t.call("GET", `/api/session/${missing}`)
      await t.call("POST", `/api/session/${missing}/prompt`, { text: "hi" })
      await t.call("GET", `/api/session/${missing}/message`)
      await t.call("POST", `/api/session/${missing}/interrupt`)
      await t.call("DELETE", `/api/session/${missing}`)
      await t.call("PATCH", `/api/session/${missing}`, { title: "x" })
    })
    await t.step("a body that does not fit", async () => {
      await t.call("POST", `/api/session/${id}/prompt`, {})
      await t.call("POST", `/api/session/${id}/prompt`, { text: 1 })
      await t.call("POST", "/api/session", { location: 5 })
      await t.call("GET", "/api/session/not-an-id")
      await t.call("GET", "/api/session?limit=lots")
    })
    await t.step("things that do not exist", async () => {
      await t.call("GET", "/api/nothing-here")
      await t.call("GET", `/api/session/${id}/permission/per_${"0".repeat(12)}${"a".repeat(14)}`)
      await t.call("POST", `/api/session/${id}/permission/per_${"0".repeat(12)}${"a".repeat(14)}/reply`, { decision: "once" })
      await t.call("GET", t.at(`/api/shell/sh_${"0".repeat(12)}${"a".repeat(14)}`))
      await t.call("POST", `/api/session/${id}/command`, { name: "no-such-command", text: "" })
      await t.call("POST", `/api/session/${id}/agent`, { agent: "nobody" })
      await t.call("GET", t.at("/api/command", "/no/such/directory"))
    })
    await t.step("no password", async () => {
      for (const [what, headers] of [["none", {}], ["wrong", { authorization: `Basic ${btoa("opencode:nope")}` }]] as const) {
        const reply = await fetch(`${t.server.base}/api/session`, { headers })
        t.note(what, { status: reply.status, body: await reply.text(), asks: reply.headers.get("www-authenticate") })
      }
    })
  }),

  scenario("the model fails", async (t) => {
    const id = await t.session("failing")
    await t.step("a request the model refuses", async () => { await t.say(id, "DO fail 400"); await t.idle(id) })
    await t.step("a key the model refuses", async () => { await t.say(id, "DO fail 401"); await t.idle(id) })
    await t.step("the next message still works", async () => { await t.say(id, "hello again"); await t.idle(id); await t.history(id) })
    await t.step("a server error is tried again until stopped", async () => {
      const asked = t.model.asked.length
      await t.say(id, "DO fail 500")
      await t.server.until("a second try", () => t.model.asked.length >= asked + 2, 20000); await t.quietEvents(400)
      await t.call("POST", `/api/session/${id}/interrupt`)
      await t.idle(id)
    })
  }),
]
