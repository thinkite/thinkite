import path from "node:path"
import { clientMcp, remoteMcp } from "../lib/mcp"
import { scenario } from "../lib/scenario"

let remote: ReturnType<typeof remoteMcp>
const code = (source: string) => `DO execute ${JSON.stringify({ code: source })}`

export default [
  scenario("tools of the client", async (t) => {
    const id = await t.session("panel")
    const panel = clientMcp(t); await panel.ready()
    await t.step("listed", () => t.call("GET", t.at("/api/mcp")))
    await t.step("called", async () => { await t.say(id, 'DO panel_open {"url":"http://example.test"}'); await t.idle(id); t.note("the client was asked", panel.calls) })
    await t.step("called from a script", async () => { await t.say(id, code('return await tools.panel.open({ url: "http://two.test" })')); await t.idle(id); t.note("the client was asked", panel.calls.at(-1)) })
    await t.step("gone after it disconnects", async () => { panel.ws.close(); await t.quietEvents(500); await t.call("GET", t.at("/api/mcp")); await t.say(id, "hello"); await t.idle(id) })
    await t.step("disconnects during a call", async () => {
      const mute = clientMcp(t, "never"); await mute.ready()
      await t.say(id, "DO panel_open {}"); await t.server.until("the call", () => mute.calls.length); mute.ws.close(); await t.idle(id)
    })
  }),

  scenario("a tool server started as a command", async (t) => {
    const id = await t.session("local")
    await t.server.until("the server", async () => (await t.quiet("GET", t.at("/api/mcp"))).some((s: any) => s.status.status === "connected")); await t.quietEvents(400)
    await t.step("listed", () => t.call("GET", t.at("/api/mcp")))
    await t.step("called", async () => { await t.say(id, 'DO local_add {"a":2,"b":3}'); await t.idle(id) })
    await t.step("fails", async () => { await t.say(id, "DO local_broken {}"); await t.idle(id) })
    await t.step("called from a script", async () => { await t.say(id, code("const r = await tools.local.add({ a: 4, b: 5 }); return r.sum * 2")); await t.idle(id) })
    await t.step("history", () => t.history(id))
  }, () => ({ mcp: { servers: { local: { type: "local", command: [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-command.ts")] }, off: { type: "local", command: ["false"], disabled: true } } } })),

  scenario("a tool server with everything", async (t) => {
    const id = await t.session("rich")
    await t.server.until("the server", async () => (await t.quiet("GET", t.at("/api/mcp"))).every((s: any) => s.status.status === "connected")); await t.quietEvents(600)
    const run = (name: string, call: string) => t.step(name, async () => { await t.say(id, `DO ${call}`); await t.idle(id) })
    const form = async () => { await t.server.until("the form", async () => (await t.quiet("GET", t.at("/api/session/global/form"))).length); return (await t.quiet("GET", t.at("/api/session/global/form")))[0].id }
    await t.step("listed", async () => { await t.call("GET", t.at("/api/mcp")); await t.call("GET", t.at("/api/mcp/resource")) })
    await run("a tool the model sees", 'gear_echo {"text":"hi"}')
    await run("arguments in the wrong form", 'gear_echo {"text":"hi","times":"2","loud":"true","words":"a","extra":1,"note":null}')
    await run("a picture and a file", "gear_media {}")
    await run("a structured error", "gear_fail {}")
    await run("a tool that is not allowed", "gear_secret {}")
    await t.step("a question to the user", async () => {
      await t.say(id, "DO gear_ask {}"); const one = await form()
      await t.call("GET", t.at("/api/form")); await t.call("POST", t.at(`/api/session/global/form/${one}/reply`), { answer: { name: "Ada", size: "l", count: 2, tags: ["x"] } }); await t.idle(id)
    })
    await t.step("a question nobody answers", async () => { await t.say(id, "DO gear_ask {}"); await t.call("DELETE", t.at(`/api/session/global/form/${await form()}`)); await t.idle(id) })
    await t.step("a page to visit", async () => { await t.say(id, "DO gear_visit {}"); await form(); await t.call("GET", t.at("/api/form")); await t.idle(id) })
    await run("the lists of the servers", "thinkite_list_mcp_resources {}")
    await run("something the server has", 'thinkite_read_mcp_resource {"server":"gear","uri":"note://one"}')
    await run("something it does not have", 'thinkite_read_mcp_resource {"server":"gear","uri":"note://none"}')
    await t.step("prompts are commands", async () => {
      t.note("commands", (await t.quiet("GET", t.at("/api/command"))).filter((c: any) => c.name.startsWith("gear")))
      await t.call("POST", `/api/session/${id}/command`, { name: "gear:greet", text: "" })
      await t.call("POST", `/api/session/${id}/command`, { name: "gear:greet", text: "'Ada L' warmly" }); await t.idle(id)
    })
    await t.step("a new tool", async () => { await t.say(id, "DO gear_grow {}"); await t.idle(id); await t.quietEvents(500); await t.say(id, 'DO gear_new_tool {}'); await t.idle(id) })
    await t.step("the server ends in the middle", async () => { await t.say(id, "DO gear_die {}"); await t.idle(id); await t.quietEvents(300) })
    await run("and comes back when it is needed", 'gear_echo {"text":"again"}')
    await run("the wrong name for the shell", 'bash {"command":"echo ok","cwd":"."}')
  }, () => ({ permissions: [{ action: "shell", resource: "*", effect: "allow" }, { action: "gear_secret", resource: "*", effect: "deny" }], mcp: { servers: { gear: { type: "local", codemode: false, command: [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-rich.ts")] } } } })),

  scenario("a tool server that needs a login", async (t) => {
    const one = async () => (await t.quiet("GET", t.at("/api/integration"))).find((i: any) => i.name === "remote")
    const status = () => t.quiet("GET", t.at("/api/mcp")).then((l: any[]) => l[0].status.status)
    await t.server.until("the refusal", async () => (await status()) === "needs_auth"); await t.quietEvents(400)
    const method = (await one()).methods[0].id, base = `/api/integration/${(await one()).id}/connect/oauth`
    const begin = async () => (await t.call("POST", t.at(base), { methodID: method })).body.data
    const address = (url: string) => { const u = new URL(url); t.note("login address", { path: u.pathname, asks: [...u.searchParams.keys()].sort(), client: u.searchParams.get("client_id") }); return u }
    await t.step("needs a login", async () => { await t.call("GET", t.at("/api/mcp")); t.note("integration", await one()) })
    await t.step("begin and give up", async () => {
      const a = await begin(); address(a.url)
      await t.call("GET", t.at(`${base}/${a.attemptID}`)); await t.call("DELETE", t.at(`${base}/${a.attemptID}`)); await t.call("GET", t.at(`${base}/${a.attemptID}`))
    })
    await t.step("the login is refused", async () => {
      const a = await begin(), u = address(a.url), back = new URL(u.searchParams.get("redirect_uri")!)
      back.searchParams.set("code", "bad"); back.searchParams.set("state", u.searchParams.get("state")!)
      t.note("page", (await fetch(back)).status); await t.server.until("the result", async () => (await t.quiet("GET", t.at(`${base}/${a.attemptID}`))).status !== "pending")
      await t.call("GET", t.at(`${base}/${a.attemptID}`))
    })
    await t.step("the login works", async () => {
      const a = await begin(), u = address(a.url), back = new URL(u.searchParams.get("redirect_uri")!)
      back.searchParams.set("code", "good"); back.searchParams.set("state", u.searchParams.get("state")!)
      t.note("page", (await fetch(back)).status); await t.server.until("the connection", async () => (await status()) === "connected")
      await t.call("GET", t.at(`${base}/${a.attemptID}`)); await t.call("GET", t.at("/api/mcp"))
    })
    await t.step("complete a login that does not exist", () => t.call("POST", t.at(`${base}/con_${"0".repeat(12)}${"a".repeat(14)}/complete`), { code: "x" }))
    await t.quietEvents(400)
    await t.step("its tool works", async () => { const id = await t.session("remote"); await t.say(id, "DO remote_ping {}"); await t.idle(id) })
    remote.stop()
  }, () => { remote = remoteMcp(); return { mcp: { servers: { remote: { type: "remote", url: remote.url } } } } }),

  scenario("scripts", async (t) => {
    const id = await t.session("scripts")
    const run = (name: string, source: string) => t.step(name, async () => { await t.say(id, code(source)); await t.idle(id) })
    await run("a value", "return [1, 2, 3].map((n) => n * 2)")
    await run("a tool", 'const r = await tools.read({ path: "a.txt" }); return typeof r')
    await run("two tools at once", 'const [a, b] = await Promise.all([tools.glob({ pattern: "*.txt" }), tools.grep({ pattern: "one" })]); return [typeof a, typeof b]')
    await run("printed text", 'console.log("hello", { a: 1 }); return null')
    await run("an error", 'throw new Error("on purpose")')
    await run("code that does not parse", "return (")
    await run("a tool that fails", 'try { await tools.read({ path: "missing.txt" }) } catch (e) { return "caught " + e.message }')
    await run("no access to the machine", "return [typeof process, typeof require, typeof fetch, typeof Bun]")
    await t.step("a command inside still asks", async () => { await t.say(id, code('return await tools.shell({ command: "printf inside" })')); await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("a command inside that fails", async () => { await t.say(id, code('const r = await tools.shell({ command: "exit 4" }); return r.exitCode')); await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("a refused command inside", async () => { await t.say(id, code('return await tools.shell({ command: "touch never.txt" })')); await t.answer(id, await t.permission(id), "reject", "no"); await t.idle(id); t.note("never.txt", t.read("never.txt")) })
    await t.step("stopped while a command inside waits", async () => { await t.say(id, code('return await tools.shell({ command: "touch never.txt" })')); await t.permission(id); await t.quietEvents(); await t.call("POST", `/api/session/${id}/interrupt`); await t.idle(id); await t.call("GET", `/api/session/${id}/permission`) })
    await t.step("stopped in an endless loop", async () => {
      await t.say(id, code("while (true) {}")); await t.server.until("the script", () => t.server.events.some((e) => e.type === "session.tool.called" && JSON.stringify(e.data).includes("while (true)")))
      await t.quietEvents(); t.note("still running", await t.active(id)); await t.call("POST", `/api/session/${id}/interrupt`); await t.idle(id)
    })
  }),
]
