// What else can come along with a message, commands of the user in all their forms, and what happens to summaries and
// moves while the agent works.
import fs from "node:fs"
import path from "node:path"
import { scenario, type Context } from "../lib/scenario"

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const allow = () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })
const talk = async (t: Context, id: string, text: string, extra: object = {}) => { await t.say(id, text, extra); await t.idle(id) }
/** Waits until the agent runs a command, which is after everything before it was written down. */
const running = (t: Context, command: string) => t.server.until("the command", () => t.server.events.some((e) => e.type === "session.tool.called") && t.server.events.some((e) => e.type === "shell.created" && e.data.info.command.includes(command)))
const settings = (t: { server: { home: string } }, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) { const file = path.join(t.server.home, "config", name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
}
const SKILLS = {
  "skill/greeting/SKILL.md": "---\nname: greeting\ndescription: How to greet\n---\nAlways wave.\n",
  "skill/quiet/SKILL.md": "---\nname: quiet\ndescription: How to be quiet\n---\nSay nothing.\n",
}

export default [
  scenario("kinds of attachments", async (t) => {
    const id = await t.session("files"), at = (name: string) => ({ uri: `file://${t.file(name)}`, name })
    fs.mkdirSync(t.file("folder/inner"), { recursive: true }); fs.writeFileSync(t.file("folder/b.txt"), "b\n"); fs.writeFileSync(t.file("long.txt"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"))
    fs.writeFileSync(t.file("page.md"), "# Title\n"); fs.writeFileSync(t.file("data.bin"), Buffer.from([0, 1, 2, 3, 255])); fs.writeFileSync(t.file("fake.png"), "not a picture\n")
    await t.step("a folder", () => talk(t, id, "look", { files: [at("folder")] }))
    await t.step("some lines", () => talk(t, id, "look", { files: [{ uri: `file://${t.file("long.txt")}?start=3&end=5`, name: "long.txt" }] }))
    await t.step("mentioned in the text", () => talk(t, id, "see @page.md now", { files: [{ ...at("page.md"), mention: { start: 4, end: 12, text: "@page.md" } }] }))
    await t.step("nobody can read it", () => talk(t, id, "look", { files: [at("data.bin"), at("fake.png")] }))
    await t.step("text in the message itself", () => talk(t, id, "look", { files: [{ uri: "data:text/plain;base64,aGkgdGhlcmU=", name: "note.txt" }, { uri: "data:application/json,%7B%22a%22%3A1%7D", name: "a.json" }] }))
    await t.step("two pictures and a file", () => talk(t, id, "look", { files: [{ uri: PNG, name: "a.png" }, at("a.txt"), { uri: PNG }] }))
    await t.step("nothing but a file", () => talk(t, id, "", { files: [at("a.txt")] }))
    await t.step("not an address", () => t.say(id, "look", { files: [{ uri: "nonsense" }] }))
    await t.step("somewhere else", () => t.say(id, "look", { files: [{ uri: "https://example.com/a.txt" }] }))
    await t.step("ask once about them", async () => {
      await t.call("POST", `/api/session/${id}/generate`, { prompt: "what is it", files: [at("a.txt")] })
      await t.call("POST", `/api/session/${id}/generate`, { prompt: "what is it", files: [at("data.bin")] })
    })
    await t.step("history", () => t.history(id))
  }, allow),

  scenario("skills and agents in a message", async (t) => {
    const id = await t.session("skills")
    await t.step("one skill, twice", () => talk(t, id, "$greeting please", { skills: [{ id: "greeting", mention: { start: 0, end: 9, text: "$greeting" } }, { id: "greeting" }] }))
    await t.step("nothing but a skill", () => talk(t, id, "", { skills: [{ id: "quiet" }] }))
    await t.step("which agents it may start", async () => { t.note("subagents", (t.server.model.asked.at(-1)!.body.tools!.find((x) => x.function.name === "subagent")!.function as any).description.split("Available")[1]) })
    await t.step("one that does not exist", () => t.say(id, "hi", { skills: [{ id: "nope" }] }))
    await t.step("an agent", () => talk(t, id, "@general look", { agents: [{ name: "general", mention: { start: 0, end: 8, text: "@general" } }] }))
    await t.step("a new one, a changed one and one less", async () => {
      settings(t, { "skill/loud/SKILL.md": "---\nname: loud\ndescription: How to be loud\n---\nShout.\n", "skill/quiet/SKILL.md": "---\nname: quiet\ndescription: How to whisper\n---\nWhisper.\n" })
      fs.rmSync(path.join(t.server.home, "config/skill/greeting"), { recursive: true })
      await t.server.until("the new skills", async () => { const list = await t.quiet("GET", t.at("/api/command")); return Array.isArray(list) })
      await Bun.sleep(1500); await talk(t, id, "go on")
    })
    await t.step("the tool", async () => { await talk(t, id, 'DO skill {"id":"loud"}'); await talk(t, id, 'DO skill {"id":"nope"}') })
    await t.step("history", () => t.history(id))
  }, (server) => {
    settings({ server }, SKILLS)
    return { permissions: [...allow().permissions, { action: "subagent", resource: "never", effect: "deny" }], agents: { writer: { mode: "subagent", description: "Writes" }, Bare: { mode: "all" }, never: { mode: "subagent" }, secret: { mode: "subagent", hidden: true } } }
  }),

  scenario("commands with a name", async (t) => {
    const id = await t.session("commands"), run = async (name: string, text = "", extra = {}) => { await t.call("POST", `/api/session/${id}/command`, { name, text, ...extra }); await t.idle(id) }
    await t.step("which there are", () => t.call("GET", t.at("/api/command")))
    await t.step("arguments", async () => { await run("args", 'one "two words" three four'); await run("plain", "and more"); await run("plain") })
    await t.step("output of a command", () => run("shell"))
    await t.step("another model", async () => { await run("model"); await t.call("GET", `/api/session/${id}`) })
    await t.step("another agent", async () => { await run("planned"); await t.call("GET", `/api/session/${id}`) })
    await t.step("with a file", () => run("plain", "see", { files: [{ uri: `file://${t.file("a.txt")}`, name: "a.txt" }], delivery: "queue" }))
    await t.step("one that does not exist", () => run("nope"))
    await t.step("one that comes with the server", async () => { await run("review", "costs $5 and $1") })
    await t.step("history", () => t.history(id))
  }, (server) => {
    settings({ server }, {
      "command/args.md": "---\ndescription: All kinds\n---\nFirst $1, second $2, rest $3. All: $ARGUMENTS\n",
      "command/plain.md": "Do something\n",
      "command/shell.md": "---\ndescription: Runs something\n---\nSee !`printf one; printf two >&2` and !`printf three`.\n",
      "command/planned.md": "---\nagent: plan\n---\nPlan it\n",
      "command/deep/inner.md": "Deep $ARGUMENTS\n",
    })
    return { ...allow(), commands: { model: { template: "With another model", description: "Switches", model: "fake/other" } } }
  }),

  scenario("a command for a subagent", async (t) => {
    const id = await t.session("parent")
    await t.step("run", async () => {
      await t.call("POST", `/api/session/${id}/command`, { name: "helper", text: "find it" })
      await t.server.until("the report", async () => (await t.messages(id)).some((m) => m.type === "synthetic")); await t.idle(id)
    })
    await t.step("its session", async () => {
      const child = (await t.quiet("GET", `/api/session?parentID=${id}`))[0]
      await t.call("GET", `/api/session/${child.id}`); await t.history(child.id); await t.history(id)
    })
  }, (server) => { settings({ server }, { "command/helper.md": "---\ndescription: Helps\nagent: general\nsubagent: true\n---\nHelp: $ARGUMENTS\n" }); return allow() }),

  scenario("a summary while busy", async (t) => {
    const id = await t.session("busy")
    const compact = (extra = {}) => t.call("POST", `/api/session/${id}/compact`, extra)
    await t.step("nothing to sum up", async () => { await compact(); await t.idle(id); await t.history(id) })
    await talk(t, id, "one")
    await t.step("before the next step", async () => {
      await t.say(id, 'DO shell {"command":"sleep 1; echo done"}'); await running(t, "echo done")
      await compact(); await t.call("GET", `/api/session/${id}/inbox`); await t.idle(id)
    })
    await t.step("after everything else", async () => {
      await t.say(id, 'DO shell {"command":"sleep 1; echo again"}'); await running(t, "echo again")
      await compact({ delivery: "queue" }); await t.say(id, "and then", { delivery: "queue" }); await t.idle(id)
    })
    await t.step("the same ID twice", async () => { const own = `msg_${"0".repeat(12)}${"b".repeat(14)}`; await compact({ id: own }); await t.idle(id); await compact({ id: own }); await t.call("POST", `/api/session/${id}/prompt`, { id: own, text: "x" }) })
    await talk(t, id, "something new")
    await t.step("stopped", async () => {
      let open!: () => void; t.server.model.gate = new Promise((resolve) => (open = resolve))
      await compact(); await t.server.until("the request", () => t.server.model.asked.some((a) => a.last.includes("<template>") && !a.done))
      await t.call("POST", `/api/session/${id}/interrupt`); open(); t.server.model.gate = undefined; await t.idle(id)
    })
    await t.step("history", () => t.history(id))
  }, allow),

  scenario("move while busy", async (t) => {
    const other = path.join(t.server.root, "other"); fs.mkdirSync(other); fs.writeFileSync(path.join(other, "b.txt"), "elsewhere\n")
    const id = await t.session("move")
    await talk(t, id, "one"); await t.server.ready(other); await t.quietEvents()
    await t.step("before the next step", async () => {
      await t.say(id, 'DO shell {"command":"sleep 1; echo done"}'); await running(t, "echo done")
      await t.call("POST", `/api/session/${id}/move`, { directory: other }); await t.call("GET", `/api/session/${id}/inbox`); await t.idle(id)
      await t.call("GET", `/api/session/${id}`)
    })
    await t.step("back by a relative path", async () => { await t.call("POST", `/api/session/${id}/move`, { directory: "../project" }); await talk(t, id, 'DO read {"path":"a.txt"}'); await t.history(id) })
    await t.step("to a file", () => t.call("POST", `/api/session/${id}/move`, { directory: "a.txt" }))
  }, allow),

  scenario("a copy of a copy", async (t) => {
    const id = await t.session("first"), fork = async (from: string, body = {}) => (await t.call("POST", `/api/session/${from}/fork`, body)).body.data
    await t.step("with nothing in it", () => t.call("POST", `/api/session/${id}/fork`, {}))
    await talk(t, id, "one"); await t.quiet("PUT", `/api/experimental/session/${id}/instructions/entries/app`, { value: { tone: "brief" } }); await talk(t, id, 'DO write {"path":"w.txt","content":"new"}')
    await t.step("twice", async () => { const a = await fork(id), b = await fork(a.id); await talk(t, b.id, "deeper"); await t.history(b.id); await t.call("GET", `/api/experimental/session/${b.id}/instructions/entries`) })
    await t.step("after a summary", async () => {
      await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id); await talk(t, id, "after")
      const c = await fork(id); await talk(t, c.id, "more"); await t.call("GET", `/api/session/${c.id}/context`)
      const users = (await t.messages(id)).filter((m) => m.type === "user"), d = await fork(id, { before: users[1].id }); await talk(t, d.id, "before it"); await t.call("GET", `/api/session/${d.id}/context`)
    })
    await t.step("a message of another session", async () => { const other = await t.session("other"); await t.call("POST", `/api/session/${other}/fork`, { before: (await t.messages(id))[0].id }) })
  }, allow),
]
