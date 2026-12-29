// Scripts: what the tools give them, how they find tools, what they may reach, and what the model is told afterwards.
import fs from "node:fs"
import path from "node:path"
import { scenario, type Context } from "../lib/scenario"

const code = (source: string) => `DO execute ${JSON.stringify({ code: source })}`
const shapes = () => ({ permissions: [{ action: "shell", resource: "*", effect: "allow" }], mcp: { servers: { "my shapes": { type: "local", command: [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-shapes.ts")] } } } })
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const runner = (t: Context, id: string) => (name: string, source: string) => t.step(name, async () => { await t.say(id, code(source)); await t.idle(id) })
const connected = async (t: Context) => { await t.server.until("the server", async () => (await t.quiet("GET", t.at("/api/mcp"))).every((s: any) => s.status.status === "connected")); await t.quietEvents(500) }

export default [
  scenario("what tools give a script", async (t) => {
    fs.mkdirSync(t.file("many")); for (let i = 1; i <= 5; i++) fs.writeFileSync(t.file(`many/${i}.md`), `line one\nword word ${i}\n`)
    fs.writeFileSync(t.file("dot.png"), Buffer.from(pixel, "base64")); fs.writeFileSync(t.file("wide.txt"), `short\n${"x".repeat(60_000)}\nend\n`)
    fs.mkdirSync(t.file(".thinkite/skills/tidy"), { recursive: true }); fs.writeFileSync(t.file(".thinkite/skills/tidy/SKILL.md"), "---\nname: tidy\ndescription: Tidies up\n---\nPut things away.\n")
    const id = await t.session("results"), run = runner(t, id)
    await run("a file", 'return [await tools.read({ path: "a.txt" }), await tools.read({ path: "many/1.md", offset: 2, limit: 1 }), await tools.read({ path: "many/1.md", limit: 1 }), await tools.read({ path: "many/1.md", offset: 9 })]')
    await run("a folder", 'return [await tools.read({ path: "many" }), await tools.read({ path: "many", offset: 2, limit: 2 })]')
    await run("a picture", 'const r = await tools.read({ path: "dot.png" }); return Object.keys(r).concat(r.mime, r.name, r.uri.replace(/.*project/, ""))')
    await run("a line that is too long", 'const out = []; for (const offset of [1, 2, 3]) try { out.push(await tools.read({ path: "wide.txt", offset })) } catch (e) { out.push(e.message) } return out')
    await run("searches", 'const byName = (list) => list.sort((a, b) => (a.path ?? a.entry.path) < (b.path ?? b.entry.path) ? -1 : 1); return [byName(await tools.glob({ pattern: "many/*.md" })), await tools.glob({ pattern: "*.nothing" }), (await tools.glob({ pattern: "many/*.md", limit: 2 })).length, byName(await tools.grep({ pattern: "word", path: "many" })), await tools.grep({ pattern: "o", path: "many/1.md", limit: 1 })]')
    await run("a file that is written", 'const w = await tools.write({ path: "new.txt", content: "one\\ntwo\\n" }); const again = await tools.write({ path: "new.txt", content: "three\\n" }); const e = await tools.edit({ path: "a.txt", oldString: "one", newString: "1" }); return [w, again, e]')
    t.note("new.txt", t.read("new.txt"))
    await run("a skill", 'return await tools.skill({ id: "tidy" })')
    await run("a command", 'const r = await tools.shell({ command: "echo out; echo err >&2" }); return r')
    await run("a command with a signal", 'const r = await tools.shell({ command: "kill -9 $$" }); return r')
    await run("a command that prints a lot", 'const r = await tools.shell({ command: "seq 1 30000" }); return [r.exitCode, r.truncated, r.output.length, r.output.slice(0, 20), r.output.slice(-20), typeof r.fullOutputPath]')
    await run("a command in another folder", 'return (await tools.shell({ command: "ls | head -2", cwd: "many" })).output')
    await run("a command that takes too long", 'try { return await tools.shell({ command: "echo begun; sleep 5", timeout: 700 }) } catch (e) { return e.message }')
    await run("a command that takes too long and says nothing", 'return await tools.shell({ command: "sleep 5", timeout: 300 })')
    await run("wrong arguments", 'const out = []; for (const f of [() => tools.read({}), () => tools.read({ path: 5 }), () => tools.read("a.txt"), () => tools.read(), () => tools.read({ path: "a.txt" }, 1), () => tools.read({ path: "a.txt", limit: "1", more: true })]) try { out.push(await f()) } catch (e) { out.push(e.message) } return out')
  }, () => ({ permissions: [{ action: "shell", resource: "*", effect: "allow" }] })),

  scenario("a script finds its tools", async (t) => {
    const id = await t.session("find"); await connected(t)
    const run = runner(t, id)
    await run("by words", 'return ["users", "list group", "delete issues", "term", "tracker", "搜索", ""].map((q) => { const r = search(q); return [q, r.items.map((i) => i.path), r.remaining, r.next] })')
    await run("with their signatures", 'return search({ query: "createIssue" }).items[0].signature + "\\n" + search("list_users").items[0].signature')
    await run("all signatures", 'return search({ limit: 50 }).items.map((i) => i.signature + " // " + i.description).join("\\n")')
    await run("in parts", 'return [search({ limit: 3 }), search({ limit: 3, offset: 12 }), search({ namespace: "opencode" }), search({ namespace: "tools.my_shapes", query: "user", limit: 1 }), search({ namespace: "nothing" })].map((r) => [r.items.map((i) => i.path), r.remaining, r.next])')
    await run("by their name", 'return [search("my_shapes.json"), search("tools.my_shapes.json"), search(\'tools.my_shapes["delete-issue"]\'), await tools.search("plain"), await search("empty")].map((r) => r.items.map((i) => i.path))')
    await run("with wrong words", 'const out = []; for (const q of [5, { limit: 0 }, { limit: "3" }, { what: 1 }, [], null]) try { out.push(search(q).items.length) } catch (e) { out.push([e.name, e.message]) } return out')
    await run("the wrong search", "return search({ limit: -1 })")
    await run("by their keys", "return [Object.keys(tools), Object.keys(tools.my_shapes), Object.keys(tools.opencode), typeof tools.my_shapes, typeof tools.my_shapes.json, typeof tools.nothing.at.all]")
    await run("not at all", 'const out = []; for (const f of [() => tools.nothing({}), () => tools.my_shapes.list_user({}), () => tools.my_shapes_json({}), () => tools.my_shapes({}), () => tools.execute({}), () => tools.reed({ path: "a" }), () => Object.keys(tools.nothing)]) try { out.push(await f()) } catch (e) { out.push(e.message) } return out')
    await run("not at all, and nobody catches it", "return await tools.my_shapes.list_user({})")
    await run("a group is not a tool", "return await tools.my_shapes({})")
    await run("and calls them", 'const s = tools.my_shapes; return [await s.list_users({}), await s.json(), await s.plain({}), await s.empty({}), await s.picture({}), await s["delete-issue"]({ id: "4" }), await tools["my_shapes.echo"]({ value: { b: 1, a: [null] } })]')
    await run("and they fail", 'try { await tools.my_shapes.fails({}) } catch (e) { return [e.name, e.message, String(e), e instanceof Error] }')
    await run("with values JSON does not have", 'const e = tools.my_shapes.echo; const out = []; for (const value of [new Date(0), new Set([1, 2]), new Map([[1, 2]]), /x/, NaN, undefined, () => 1, new URL("http://a.test/b"), new Error("no"), [undefined, 1], Promise.resolve(3), new Uint8Array(2), new Uint8Array(2).buffer, new Float32Array(2), 10n]) try { out.push(await e({ value })) } catch (x) { out.push(x.message) } return out')
    await run("resources", 'return [await tools.harness.list_mcp_resources({}), await tools.harness.read_mcp_resource({ server: "my shapes", uri: "note://one" })]')
    await t.step("a resource that is not there", async () => { await t.say(id, code('return await tools.harness.read_mcp_resource({ server: "nobody", uri: "note://one" })')); await t.idle(id) })
    await t.step("a tool for scripts called without one", async () => { await t.say(id, "DO my_shapes_json {}"); await t.idle(id) })
  }, shapes),

  scenario("what the model hears of a script", async (t) => {
    const id = await t.session("told"); await connected(t)
    const run = runner(t, id)
    await run("nothing", "const a = 1")
    await run("the last expression", "const a = 1; a + 1")
    await run("types are left out", "const a: number = 4; type B = { c: string }; return a as unknown")
    await run("the session", "return typeof sessionID + sessionID.length")
    await run("text blocks", "// @input: body <<'END'\nit's `here`\n\n// @input: other <<X\nEND\nreturn [inputs, typeof inputs.body]")
    await run("a text block that ends too early", "// @input: body <<END\none\nEND\ntwo\nEND\nreturn inputs.body")
    await run("a text block without an end", "// @input: body <<END\none")
    await run("two text blocks with one name", "// @input: a <<X\nX\n// @input: a <<X\nX\nreturn 1")
    await run("a comment that looks like one", "return 1\n// @input: body <<END")
    await run("printed text of every kind", 'console.log("%s is %d", "a", 4, { b: [1, { c: 2 }] }); console.error(new Error("bad")); console.warn(undefined, null, 1.5); console.info([1, "x"]); console.debug("d"); console.table?.([{ a: 1 }]); return "done"')
    await run("values of every kind", 'return { d: new Date(0), s: new Set([1]), m: new Map([["a", 1]]), n: NaN, u: undefined, f: () => 1, e: new Error("x"), b: new Uint8Array([1, 2]), g: "é😀" }')
    await run("more than one call and a failure", 'await tools.my_shapes.json(); await tools.my_shapes.echo({ value: "v".repeat(400) }); await tools.read({ path: "missing.txt" })')
    await run("many calls and a failure", 'for (let i = 0; i < 13; i++) await tools.my_shapes.echo({ value: i }); throw new TypeError("enough")')
    await run("a failure in a function", "function inner() { throw new RangeError(\"deep\") }\nfunction outer() {\n  inner()\n}\nouter()")
    await run("something that is not an error", 'throw { code: 5, message: "odd" }')
    await run("names that are not there", "return missing + 1")
    await run("things that do not exist here", 'const out = []; for (const f of [() => setTimeout(() => {}, 1), () => require("fs"), () => new WebSocket("x"), () => eval("1")]) try { out.push(typeof f()) } catch (e) { out.push(e.message) } return out')
    await run("an import", 'import fs from "node:fs"\nreturn 1')
    await run("a loop with calls at once", "const r = await Promise.allSettled([1, 2, 3].map((n) => n === 2 ? tools.my_shapes.fails() : tools.my_shapes.echo({ value: n }))); return r.map((x) => x.status + (x.reason?.message ?? x.value.value))")
    await run("a call nobody waits for", 'tools.my_shapes.slow({ ms: 3000 }); await tools.my_shapes.json(); return "over"')
    await run("a promise that fails unheard", 'tools.my_shapes.fails(); await tools.my_shapes.slow({ ms: 200 }); return "over"')
    await run("pictures from two calls", 'const p = tools.my_shapes.picture; await Promise.all([p(), p()]); console.log("with a note"); return null')
    await run("a large result", 'return Array.from({ length: 3000 }, (_, i) => "row " + i).join("\\n")')
    await run("a large input", 'const r = await tools.my_shapes.echo({ value: "y".repeat(20000) }); return r.value.length')
    await t.step("the wrong kind of code", async () => { await t.say(id, 'DO execute {"code":5}'); await t.idle(id); await t.say(id, "DO execute {}"); await t.idle(id) })
    await t.step("history", () => t.history(id))
  }, shapes),

  scenario("a script asks the user", async (t) => {
    const id = await t.session("asks")
    const answer = async (reply: string, message?: string) => { const request = await t.permission(id); await t.answer(id, request, reply as any, message) }
    await t.step("refused without a word", async () => { await t.say(id, code('try { await tools.shell({ command: "touch never.txt" }) } catch (e) { return ["caught", e.name, e.message] }')); await answer("reject"); await t.idle(id) })
    await t.step("refused, and nobody catches it", async () => { await t.say(id, code('await tools.shell({ command: "touch never.txt" })')); await answer("reject"); await t.idle(id) })
    await t.step("two at once, both refused", async () => { await t.say(id, code('const r = await Promise.allSettled([tools.shell({ command: "touch one" }), tools.shell({ command: "touch two" })]); return r.map((x) => x.reason?.message)')); await t.server.until("two questions", async () => (await t.quiet("GET", `/api/session/${id}/permission`)).length === 2); await answer("reject", "neither"); await t.idle(id) })
    await t.step("always", async () => { await t.say(id, code('const a = await tools.shell({ command: "printf 1" }); const b = await tools.shell({ command: "printf 2" }); return a.output + b.output')); await answer("always"); await t.idle(id) })
    await t.step("a question", async () => {
      await t.say(id, code('return await tools.question({ questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: "first" }] }] })'))
      const form = await t.form(id); t.note("the form", form); await t.call("POST", `/api/session/${id}/form/${form.id}/reply`, { answer: { q0: "A" } }); await t.idle(id)
    })
    await t.step("a question that is dismissed", async () => {
      await t.say(id, code('try { return await tools.question({ questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: "first" }] }] }) } catch (e) { return ["caught", e.message] }'))
      const form = await t.form(id); await t.call("DELETE", `/api/session/${id}/form/${form.id}`); await t.idle(id)
    })
    await t.step("a tool that is forbidden", async () => { await t.say(id, code('const out = []; for (const f of [() => tools.edit({ path: "a.txt", oldString: "one", newString: "2" }), () => tools.glob({ pattern: "*" })]) try { out.push(await f()) } catch (e) { out.push(e.message) } return out')); await t.idle(id) })
    await t.step("another agent", async () => { await t.say(id, code('const r = await tools.subagent({ agent: "general", description: "Say hello", prompt: "DO later hello" }); return [r.status, typeof r.sessionID, r.output.length]')); await t.idle(id); await t.server.until("the result", () => t.seen("background-result")); await t.idle(id) })
  }, () => ({ permissions: [{ action: "shell", resource: "*", effect: "ask" }, { action: "edit", resource: "a.txt", effect: "deny" }, { action: "glob", resource: "*", effect: "deny" }] })),

  scenario("a script and its commands", async (t) => {
    const id = await t.session("commands")
    const started = async () => { const shell = await t.server.until("the command", async () => (await t.quiet("GET", t.at("/api/shell"))).find((s: any) => s.status === "running")); await t.quietEvents(); return shell }
    await t.step("in the background", async () => { await t.say(id, code('const r = await tools.shell({ command: "sleep 0.5; echo later", background: true }); return [Object.keys(r), r.exitCode, r.truncated, r.output.split("\\n")[0].replace(/shell ID: .*/, "")]')); await t.idle(id); await t.quietEvents(1200); await t.idle(id) })
    await t.step("moved to the background by the user", async () => { await t.say(id, code('const r = await tools.shell({ command: "sleep 1.5; echo moved" }); return [Object.keys(r), r.exitCode]')); await started(); await t.call("POST", `/api/session/${id}/background`); await t.idle(id); await t.quietEvents(2000); await t.idle(id) })
    await t.step("stopped by the user", async () => {
      await t.say(id, code('await tools.read({ path: "a.txt" }); return await tools.shell({ command: "sleep 30" })')); await started()
      await t.call("POST", `/api/session/${id}/interrupt`); await t.idle(id); await t.quietEvents(500); t.note("still running", (await t.quiet("GET", t.at("/api/shell"))).filter((s: any) => s.status === "running").length)
    })
    await t.step("left alone by the script", async () => { await t.say(id, code('tools.shell({ command: "sleep 30" }); await tools.shell({ command: "sleep 0.4" }); return "done"')); await t.idle(id); await t.quietEvents(500); t.note("still running", (await t.quiet("GET", t.at("/api/shell"))).filter((s: any) => s.status === "running").length) })
    await t.step("history", () => t.history(id))
  }, () => ({ permissions: [{ action: "shell", resource: "*", effect: "allow" }] })),

  scenario("a script on the web", async (t) => {
    const site = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
      const url = new URL(request.url), show = async () => Response.json({ method: request.method, path: url.pathname + url.search, a: request.headers.get("a"), auth: request.headers.get("authorization"), type: request.headers.get("content-type"), body: await request.text() }, { headers: { "x-one": "1" } })
      if (url.pathname === "/moved") return Response.redirect("/show?moved", 302)
      if (url.pathname === "/see") return Response.redirect("/show?see", 303)
      if (url.pathname === "/kept") return Response.redirect("/show?kept", 307)
      if (url.pathname === "/around") return Response.redirect("/around", 302)
      if (url.pathname === "/secret") return Response.redirect("/forbidden", 302)
      if (url.pathname === "/lines") return new Response("one\ntwo\n", { headers: { "content-type": "text/plain" } })
      if (url.pathname === "/none") return new Response(null, { status: 204 })
      if (url.pathname === "/bad") return new Response("no", { status: 500, statusText: "Broken" })
      return show()
    } })
    const base = `http://127.0.0.1:${site.port}`
    try {
      const id = await t.session("web")
      const run = (name: string, source: string) => t.step(name, async () => { await t.say(id, code(source.replaceAll("$", base))); await t.idle(id) })
      await run("reads", 'const r = await fetch("$/show?x=1#part"); return [r.status, r.ok, r.url, r.redirected, r.statusText, r.type, r.headers.get("X-One"), r.bodyUsed, await r.json(), r.bodyUsed]')
      await run("sends", 'const out = []; for (const body of ["text", new URLSearchParams({ a: "1 2" }), new Uint8Array([104, 105]), new TextEncoder().encode("buf").buffer]) out.push(await (await fetch("$/show", { method: "POST", headers: { A: "b" }, body })).json()); return out')
      await run("sends headers of every kind", 'const get = async (headers) => (await (await fetch(new URL("$/show"), { headers })).json()).a; return [await get({ a: "1" }), await get([["a", "2"]]), await get(new Headers({ a: "3" }))]')
      await run("sends what cannot be sent", 'const out = []; for (const body of [{ a: 1 }, 5, [1]]) try { out.push((await (await fetch("$/show", { method: "POST", body })).json()).body) } catch (e) { out.push([e.name, e.message]) } return out')
      await run("follows", 'const out = []; for (const [path, init] of [["moved", { method: "POST", body: "x", headers: { authorization: "me", "content-type": "a/b" } }], ["see", { method: "PUT", body: "x" }], ["kept", { method: "POST", body: "x" }]]) { const r = await fetch("$/" + path, init); out.push([r.redirected, r.url, await r.json()]) } return out')
      await run("does not follow", 'const r = await fetch("$/moved", { redirect: "manual" }); const out = [r.status, r.headers.get("location")]; for (const [path, redirect] of [["moved", "error"], ["around"], ["secret"]]) try { out.push((await fetch("$/" + path, { redirect })).status) } catch (e) { out.push([e.name, e.message]) } return out')
      await run("other answers", 'const none = await fetch("$/none"), bad = await fetch("$/bad"); return [none.status, none.body, await none.text(), bad.ok, bad.status, bad.statusText, await bad.text()]')
      await run("in pieces", 'const r = await fetch("$/lines"); let text = ""; for await (const piece of r.body) text += new TextDecoder().decode(piece); const again = await fetch("$/lines"); const copy = again.clone(); return [text, await again.text(), (await copy.bytes()).length]')
      await run("places it may not reach", 'const out = []; for (const url of ["file:///etc/passwd", "http://a:b@127.0.0.1/", "$/forbidden", "nonsense", "ftp://a.test/"]) try { out.push((await fetch(url)).status) } catch (e) { out.push([e.name, e.message]) } return out')
      await run("nobody there", 'try { await fetch("http://127.0.0.1:9/") } catch (e) { return [e.name, typeof e.message] }')
      await run("a failure nobody catches", 'await fetch("$/forbidden")')
      await t.step("asks", async () => { await t.say(id, code(`const r = await fetch("${base}/ask", { method: "put" }); return r.status`)); const request = await t.permission(id); t.note("the question", request); await t.answer(id, request, "once"); await t.idle(id) })
      await t.step("refused with a reason", async () => { await t.say(id, code(`try { await fetch("${base}/ask") } catch (e) { return [e.name, e.message] }`)); await t.answer(id, await t.permission(id), "reject", "not there"); await t.idle(id) })
      await t.step("refused without a reason", async () => { await t.say(id, code(`try { await fetch("${base}/ask") } catch (e) { return [e.name, e.message] }`)); await t.answer(id, await t.permission(id), "reject"); await t.idle(id) })
    } finally { site.stop(true) }
  }, () => ({ permissions: [{ action: "webfetch", resource: "*/forbidden", effect: "deny" }, { action: "webfetch", resource: "*/ask", effect: "ask" }] })),
  scenario("a script looks up models", async (t) => {
    const id = await t.session("models"), run = runner(t, id)
    const ids = (input: object) => `(await tools.harness.models(${JSON.stringify(input)})).providers.map((one) => [one.id, one.models.map((model) => model.id)])`
    await run("one in full", 'return await tools.harness.models({ query: "SWIFT two" })')
    await run("only the newest of a family, unless one asks for more", `return [${ids({})}, ${ids({ all: true })}, ${ids({ query: "swift" })}]`)
    await run("of one provider", `return [${ids({ provider: "a shop" })}, ${ids({ provider: "SHOP" })}, ${ids({ provider: "nobody" })}]`)
    await run("page by page", 'const out = []; let offset = 0; while (offset !== null) { const page = await tools.harness.models({ all: true, limit: 2, offset }); out.push([page.total, page.next, page.providers.map((one) => one.models.length)]); offset = page.next } return out')
    await run("too many", "try { await tools.harness.models({ limit: 1000 }) } catch (e) { return e.message }")
  }, (server) => ({
    providers: {
      fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: server.model.url, apiKey: "x" }, models: { fake: { name: "Fake", capabilities: { tools: true }, limit: { context: 100000, output: 8000 } } } },
      shop: {
        name: "A Shop", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: server.model.url, apiKey: "x" }, models: {
          "swift-1": { name: "Swift One", family: "swift", releaseDate: "2025-01-01" },
          "swift-2": { name: "Swift Two", family: "swift", releaseDate: "2026-01-01", cost: { input: 1, output: 2 } },
          "swift-2-free": { name: "Swift Two Free", family: "swift", releaseDate: "2026-01-01" },
          painter: { name: "Painter", type: "image" },
          plain: { name: "Plain" },
        },
      },
    },
  })),
  scenario("sessions write to each other", async (t) => {
    fs.mkdirSync(t.file("sub"))
    const id = await t.session("asks"), run = runner(t, id)
    const harness = (call: string) => `try { return await tools.harness.${call} } catch (e) { return e.message }`
    const newest = () => t.server.events.findLast((e) => e.type === "session.created")!.data.sessionID
    let other = ""
    await t.step("a new session with a first message", async () => {
      await t.say(id, code(harness('create_session({ title: "helper", prompt: "hello there" })'))); await t.idle(id)
      other = newest(); await t.idle(other)
      await t.call("GET", `/api/session/${other}`); await t.history(other); await t.history(id)
    })
    await t.step("somewhere else, for the user to begin", async () => {
      await t.say(id, code(harness('create_session({ directory: "sub", agent: "plan", model: "fake/fake", title: "" })'))); await t.idle(id)
      await t.call("GET", `/api/session/${newest()}`)
    })
    await run("no such folder", harness('create_session({ directory: "nowhere" })'))
    await run("agents that cannot", `const out = []; for (const agent of ["explore", "title", "nobody"]) try { out.push(await tools.harness.create_session({ agent })) } catch (e) { out.push(e.message) } return out`)
    await run("no such model", harness('create_session({ model: "fake/none" })'))
    await run("which there are", `const all = (await tools.harness.list_sessions({})).sessions; const some = await tools.harness.list_sessions({ title: "HELP", allProjects: true }); return [all.map((one) => [one.title, one.directory, isNaN(Date.parse(one.updated))]), some.sessions.map((one) => one.sessionID), await tools.harness.list_sessions({ title: "nothing like it" })]`)
    await t.step("to one that rests", async () => {
      await t.say(id, code(harness(`prompt_session({ sessionID: "${other}", text: "how is it going" })`))); await t.idle(id); await t.idle(other)
      await t.history(other)
    })
    await t.step("to one at work", async () => {
      await t.say(other, 'DO shell {"command":"printf busy"}'); const request = await t.permission(other)
      await t.say(id, code(`return [${["later", "now"].map((text) => `await tools.harness.prompt_session({ sessionID: "${other}", text: "${text}", queue: ${text === "later"} })`)}]`)); await t.idle(id)
      await t.call("GET", `/api/session/${other}/inbox`)
      await t.answer(other, request, "once"); await t.idle(other); await t.history(other)
    })
    await run("to one that is not there", harness('prompt_session({ sessionID: "ses_nobody", text: "hello" })'))
    await t.step("where it came from outlives a summary", async () => {
      await t.call("POST", `/api/session/${other}/compact`, {}); await t.idle(other)
      await t.say(other, "and now"); await t.idle(other)
    })
    await t.step("a question about it", () => t.call("POST", `/api/session/${other}/generate`, { prompt: "who wrote to you" }))
    await t.step("too deep", async () => {
      await t.say(id, `DO subagent ${JSON.stringify({ agent: "general", description: "deep", prompt: code(harness(`prompt_session({ sessionID: "${other}", text: "from below" })`)) })}`)
      const child = await t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}`))[0])
      await t.idle(child.id); await t.idle(id); await t.history(child.id)
    })
    await t.step("what a session may not do, the one it makes may not do", async () => {
      const bound = await t.session("bound", { permissions: [{ action: "shell", resource: "*", effect: "deny" }] })
      await t.say(bound, code(harness("create_session({})"))); await t.idle(bound)
      await t.call("GET", `/api/session/${newest()}`)
    })
    await t.step("the rules forbid it", async () => {
      const bound = await t.session("quiet", { permissions: [{ action: "harness_prompt_session", resource: "*", effect: "deny" }] })
      await t.say(bound, code(harness(`prompt_session({ sessionID: "${other}", text: "hello" })`))); await t.idle(bound)
    })
  }, () => ({ experimental: { subagent_depth: 1 } })),
]
