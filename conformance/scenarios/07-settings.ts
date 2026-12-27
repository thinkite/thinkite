import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { scenario } from "../lib/scenario"
import { sleep } from "../lib/server"

const connect = (t: any, integration: string, body: object) => t.call("POST", t.at(`/api/integration/${integration}/connect/key`), body)

export default [
  scenario("models of the user", async (t) => {
    await t.step("settings of providers and models", async () => {
      const file = path.join(t.server.home, "config/opencode.json"), settings = JSON.parse(fs.readFileSync(file, "utf8"))
      Object.assign(settings.providers, {
        anthropic: { settings: { apiKey: "x", timeout: 5000 }, headers: { "X-Own": "1" }, models: {
          "claude-opus-5-6": { name: "My Opus", limit: { output: 4096 }, variants: [{ id: "own", body: { a: 1 } }, { id: "high", settings: { b: 2 } }], cost: { input: 1, output: 2 } },
          "claude-haiku-5-5": { disabled: true }, copy: { modelID: "claude-sonnet-5-6", name: "Copy" } } },
        "my-openai": { canonical: "openai", name: "Mine", settings: { apiKey: "y", baseURL: "http://127.0.0.1:1/v1" }, models: { "gpt-6.3-astra": {}, "local-one": { capabilities: { reasoning: { supported: true, effort: ["low", "max"] } } } } },
        plain: { package: "@ai-sdk/openai-compatible", settings: { baseURL: "https://plain.example/${PLAIN}/v1", headers: { "X-A": "b" } }, models: {
          a: {}, b: { capabilities: { input: ["text", "image"], output: ["text"], tools: false }, limit: { context: 1000, output: 100 }, release_date: "2026-01", cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0 } }, { tier: { type: "context", size: 500 }, input: 3, output: 4 }] },
          c: { package: "@ai-sdk/anthropic", variants: [] } } },
        deepseek: { env: ["MY_DEEPSEEK"], models: { "deepseek-v4.1-flash": { body: { x: 1 } } } },
      })
      fs.writeFileSync(file, JSON.stringify(settings))
      await t.server.until("the models", async () => (await t.quiet("GET", t.at("/api/provider"))).some((p: any) => p.id === "plain"))
      const models = await t.quiet("GET", t.at("/api/model"))
      for (const id of ["anthropic", "my-openai", "plain", "deepseek"]) t.note(`models of ${id}`, models.filter((m: any) => m.providerID === id).sort((a: any, b: any) => (a.id < b.id ? -1 : 1)))
      for (const id of ["anthropic", "my-openai", "plain", "deepseek"]) { await t.call("GET", t.at(`/api/provider/${id}`)); await t.call("GET", t.at(`/api/integration/${id}`)) }
      await t.call("GET", t.at("/api/provider/openai"))
    })
  }),

  scenario("what a key of OpenCode opens", async (t) => {
    const asked: string[] = [], bill = { "x-opencode-org-id": "wrk_1" }
    let answer: any = { providers: {
      "opencode-go": { name: "OpenCode Go", headers: bill, models: {} },
      opencode: { name: "Team / OpenCode", headers: bill, models: { "claude-opus-5": { disabled: true }, "gpt-5": { disabled: true } } },
      routed: { name: "Routed", package: "@ai-sdk/openai-compatible", headers: bill, env: ["HOME"], models: { one: { name: "One", settings: { apiKey: "not-this", x: 1 } } } } },
      model: "routed/one" }
    // Tells what the key opens, and passes on what is said to the model.
    const console = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(request) {
      const url = new URL(request.url), header = (name: string) => request.headers.get(name)
      if (url.pathname.endsWith("/api/v2/config")) { asked.push(`${url.pathname} ${header("authorization")} ${header("x-org-id")}`); return answer ? Response.json(answer) : new Response("", { status: 404 }) }
      asked.push(`${url.pathname} ${header("authorization")} ${header("x-opencode-org-id")}`)
      return fetch(t.model.url + url.pathname.replace("/v1", ""), { method: request.method, headers: { "content-type": "application/json", "x-opencode-session": header("x-opencode-session") ?? "" }, body: await request.text() })
    } })
    const at = `http://127.0.0.1:${console.port}`; answer.providers.routed.settings = { baseURL: `${at}/v1`, apiKey: "nor-this" }
    const account = (id: string, key: string, metadata: object, active: number) => {
      const db = new Database(t.server.database, { readwrite: true })
      db.query("INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, 'opencode', ?, ?, ?, 1, 1)").run(id, id, JSON.stringify({ type: "key", key, metadata: { server: at, ...metadata } }), active); db.close()
    }
    const look = async () => {
      t.note("asked", [...new Set(asked.splice(0))].sort())
      const providers = await t.quiet("GET", t.at("/api/provider")), models = await t.quiet("GET", t.at("/api/model"))
      for (const id of ["opencode", "opencode-go", "routed"]) {
        t.note(id, providers.find((p: any) => p.id === id) ?? "is not there")
        t.note(`models of ${id}`, models.filter((m: any) => m.providerID === id).map((m: any) => m.id).sort())
      }
      await t.call("GET", t.at("/api/model/default"))
    }
    await t.server.kill("SIGTERM"); account("cred_a", "sk-a", {}, 1); account("cred_b", "sk-b", { orgID: "wrk_b" }, 0); await t.server.start(); await t.quiet("GET", t.at("/api/provider"))
    await t.step("its models are there", look)
    await t.step("and work", async () => {
      const id = await t.session("routed", { model: { providerID: "routed", id: "one" } }); await t.say(id, "say hi"); await t.idle(id); await t.history(id)
      t.note("asked", [...new Set(asked.splice(0))].sort())
    })
    answer = undefined; await t.step("another account has none", async () => {
      await t.call("POST", t.at("/api/credential/cred_b/activate")); await t.server.until("the models", async () => (await t.quiet("GET", t.at("/api/provider"))).find((p: any) => p.id === "opencode")?.name === "OpenCode"); await look()
    })
    console.stop(true)
  }),

  scenario("agents and skills from files", async (t) => {
    await t.step("files", async () => {
      const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(t.file(name)), { recursive: true }); fs.writeFileSync(t.file(name), text) }
      write(".opencode/agents/team/reader.md", "---\ndescription: Only reads\nmode: subagent\nmodel: fake/other\nvariant: high\ncolor: '#112233'\npermissions:\n  - { action: edit, resource: '~/x', effect: deny }\n---\n\nYou read.\n")
      write(".opencode/agent/old.md", "---\nname: older\ntemperature: 0.2\nmaxSteps: 4\ntools:\n  write: false\n  webfetch: true\npermission:\n  bash:\n    '*': ask\n    git status: allow\n  task: deny\n---\nOld one.\n")
      write(".opencode/modes/careful.md", "Take care.\n")
      write(".opencode/agents/broken.md", "---\nmode: sometimes\n---\nBroken.\n")
      write(".opencode/agents/build.md", "---\ndescription: My build\n---\nBuild well.\n")
      write(".opencode/skills/tidy/SKILL.md", "---\nname: Tidy\ndescription: Tidies\n---\nTidy up.\n")
      write(".opencode/skills/quiet/SKILL.md", "---\nname: Quiet\ndisable-model-invocation: true\n---\nHush.\n")
      await t.server.until("the agents", async () => (await t.quiet("GET", t.at("/api/agent"))).some((a: any) => a.id === "careful"))
      await t.server.until("the skills", async () => (await t.quiet("GET", t.at("/api/skill"))).some((s: any) => s.id === "tidy"))
      const agents = await t.quiet("GET", t.at("/api/agent"))
      t.note("agents", agents.map((a: any) => a.id).sort())
      for (const id of ["team/reader", "older", "careful", "build"]) t.note(id, agents.find((a: any) => a.id === id))
      t.note("skills", (await t.quiet("GET", t.at("/api/skill"))).filter((s: any) => !["opencode", "report"].includes(s.id)))
    })
  }),

  scenario("accounts", async (t) => {
    const connections = async (id: string) => (await t.quiet("GET", t.at("/api/integration"))).find((i: any) => i.id === id)?.connections
    const find = async () => (await connections("deepseek")) as any[]
    const idOf = (c: any) => c.id ?? c.credentialID
    await t.step("add two keys", async () => {
      for (const label of ["One", "Two"]) await t.notice("credential.updated", () => t.call("POST", t.at("/api/integration/deepseek/connect/key"), { key: `sk-${label}`, label }))
      t.note("connections", await find())
    })
    await t.step("the models of that provider appear", async () => {
      await t.server.until("its models", async () => (await t.quiet("GET", t.at("/api/provider"))).some((p: any) => p.id === "deepseek"))
      t.note("providers", (await t.quiet("GET", t.at("/api/provider"))).map((p: any) => p.id).sort())
    })
    await t.step("rename", async () => { await t.call("PATCH", `/api/credential/${idOf((await find())[0])}`, { label: "First" }); t.note("connections", await find()) })
    await t.step("use the other", async () => { const other = (await find()).find((c) => !c.active) ?? (await find())[1]; await t.call("POST", `/api/credential/${idOf(other)}/activate`); t.note("connections", await find()) })
    await t.step("remove both", async () => { for (const c of await find()) await t.notice("credential.updated", () => t.call("DELETE", `/api/credential/${idOf(c)}`)); t.note("connections", await find()) })
    await t.step("an account that does not exist", async () => {
      const id = `cred_${"0".repeat(12)}${"a".repeat(14)}`
      await t.call("PATCH", `/api/credential/${id}`, { label: "x" }); await t.call("POST", `/api/credential/${id}/activate`); await t.call("DELETE", `/api/credential/${id}`)
    })
    await t.step("an outside login", async () => {
      await t.call("POST", t.at("/api/integration/amazon-bedrock/connect/external"), { methodID: "nothing" })
      const method = (await t.quiet("GET", t.at("/api/integration/amazon-bedrock"))).methods.find((m: any) => m.type === "external")
      await t.call("POST", t.at("/api/integration/amazon-bedrock/connect/external"), { methodID: method.id, label: "Work" })
      t.note("connections", await connections("amazon-bedrock"))
    })
    await t.step("logins that do not fit", async () => {
      const connect = (integration: string, kind: string, body: object) => t.call("POST", t.at(`/api/integration/${integration}/connect/${kind}`), body)
      await connect("nobody", "key", { key: "x" }); await connect("deepseek", "key", {}); await connect("deepseek", "key", { key: "x", answer: { a: "b" } })
      await connect("azure", "key", { key: "x" }); await connect("azure", "key", { key: "x", answer: { resourceName: "models", other: "y" } })
      await connect("amazon-bedrock", "external", { methodID: "aws-profile", answer: { profile: " " } })
    })
    await t.step("an account with a form", async () => {
      await connect(t, "azure", { key: "sk-azure", answer: { resourceName: "models" } })
      await t.server.until("its models", async () => (await t.quiet("GET", t.at("/api/provider"))).some((p: any) => p.id === "azure"))
      t.note("connections", await connections("azure")); await t.call("GET", t.at("/api/provider/azure"))
    })
  }),

  scenario("settings", async (t) => {
    const file = () => t.note("file", JSON.parse(fs.readFileSync(path.join(t.server.home, "config/opencode.json"), "utf8")).shell ?? null)
    await t.step("change one", async () => { await t.call("PATCH", t.at("/api/experimental/config"), { shell: "/bin/zsh" }); file(); await t.call("GET", t.at("/api/config")) })
    await t.step("clear it", async () => { await t.call("PATCH", t.at("/api/experimental/config"), { shell: null }); file() })
    await t.step("a value that does not fit", async () => { await t.call("PATCH", t.at("/api/experimental/config"), { shell: 5 }); file() })
    await t.step("changed on disk", async () => {
      const at = path.join(t.server.home, "config/opencode.json"), config = JSON.parse(fs.readFileSync(at, "utf8"))
      const id = await t.session("reload")
      fs.writeFileSync(at, JSON.stringify({ ...config, permissions: [{ action: "shell", resource: "*", effect: "allow" }] }))
      await t.server.until("the new rules", async () => JSON.stringify(await t.quiet("GET", t.at("/api/config"))).includes('"effect":"allow"')); await t.quietEvents(500)
      await t.say(id, 'DO shell {"command":"printf free"}'); await t.idle(id)
    })
  }),

  scenario("plugins and web search", async (t) => {
    await t.step("nothing to check or update", async () => {
      const { status, body } = await t.server.fetch("POST", t.at("/api/plugin/check"), {})
      t.note("checked", { status, plugins: body.data.filter((p: any) => p.source.type !== "builtin") })
      await t.call("POST", t.at("/api/plugin/check"), { target: "no-such-plugin" })
    })
    await t.step("search without a provider", async () => { await t.call("POST", t.at("/api/websearch"), { query: "x", providerID: "nobody" }); await t.call("POST", t.at("/api/websearch"), {}) })
  }),

  scenario("fetch pages", async (t) => {
    const page = "<html><head><title>T</title><style>a{}</style></head><body><h1>Big</h1><p>Some <b>bold</b> <a href=\"/x\">link</a></p><script>no()</script><ul><li>one</li></ul></body></html>"
    const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
      const url = new URL(request.url), send = (body: string, type: string, status = 200) => new Response(body, { status, headers: type ? { "content-type": type } : {} })
      switch (url.pathname) {
        case "/page": return send(page, "text/html; charset=utf-8")
        case "/plain": return send(`asked for ${request.headers.get("accept")}\n`, "text/plain")
        case "/json": return send('{"a":1}', "application/json")
        case "/image": return send("x", "image/png")
        case "/moved": return Response.redirect("/plain#part", 302)
        case "/around": return Response.redirect("/around", 302)
        case "/secret": return Response.redirect("/forbidden/x", 302)
        case "/forbidden/x": return send("secret", "text/plain")
        case "/slow": return new Promise<Response>((done) => setTimeout(() => done(send("late", "text/plain")), 3000))
        default: return send("nothing", "text/plain", 404)
      }
    } })
    const base = `http://127.0.0.1:${site.port}`
    try {
      const id = await t.session()
      const file = path.join(t.server.home, "config/opencode.json"), settings = JSON.parse(fs.readFileSync(file, "utf8"))
      settings.permissions.push({ action: "webfetch", resource: "*/forbidden/*", effect: "deny" }, { action: "webfetch", resource: "*/plain", effect: "ask" })
      fs.writeFileSync(file, JSON.stringify(settings))
      await t.server.until("the rules", async () => JSON.stringify(await t.quiet("GET", t.at("/api/config"))).includes("forbidden"))
      const fetches: [string, object][] = [
        ["a page", { url: `${base}/page#top` }], ["as text", { url: `${base}/page`, format: "text" }], ["as it is", { url: `${base}/page`, format: "html" }],
        ["json", { url: `${base}/json` }], ["an image", { url: `${base}/image` }], ["not there", { url: `${base}/nothing` }], ["moved", { url: `${base}/moved` }],
        ["around and around", { url: `${base}/around` }], ["to a forbidden page", { url: `${base}/secret` }], ["forbidden", { url: `${base}/forbidden/x` }],
        ["too slow", { url: `${base}/slow`, timeout: 0.5 }], ["no address", { url: "hello" }], ["another kind", { url: "file:///etc/passwd" }], ["with a password", { url: "http://a:b@127.0.0.1/" }],
        ["a long timeout", { url: `${base}/page`, timeout: 500 }],
      ]
      for (const [name, input] of fetches) await t.step(name, async () => { await t.say(id, `DO webfetch ${JSON.stringify(input)}`); await t.idle(id) })
      await t.step("asks", async () => {
        await t.say(id, `DO webfetch ${JSON.stringify({ url: `${base}/plain`, format: "text" })}`)
        await t.server.until("the question", async () => (await t.quiet("GET", `/api/session/${id}/permission`)).length)
        const [request] = await t.quiet("GET", `/api/session/${id}/permission`)
        t.note("the question", request); await t.call("POST", `/api/session/${id}/permission/${request.id}/reply`, { decision: "always" }); await t.idle(id)
      })
    } finally { site.stop(true) }
  }),

  scenario("choose a web search", async (t) => {
    const id = await t.session()
    const ask = async (answers: object[]) => {
      await t.say(id, 'DO websearch {"query":"news"}')
      for (const answer of answers) {
        await t.server.until("the form", async () => (await t.quiet("GET", `/api/session/${id}/form`)).length)
        const [form] = await t.quiet("GET", `/api/session/${id}/form`)
        t.note("the form", form); await t.call("POST", `/api/session/${id}/form/${form.id}/reply`, { answer })
        await t.server.until("the form to go", async () => !(await t.quiet("GET", `/api/session/${id}/form`)).some((f: any) => f.id === form.id))
      }
      await t.idle(id)
    }
    await t.step("switch it off", async () => { await ask([{ choice: "disable" }]) })
    await t.step("it stays off", async () => { await t.call("POST", t.at("/api/websearch"), { query: "x" }); await t.say(id, "Hello"); await t.idle(id) })
  }),

  scenario("lists that change", async (t) => {
    const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
    const own = (name: string) => path.join(t.server.home, "config", name)
    const settings = (change: object) => write(own("opencode.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(own("opencode.json"), "utf8")), ...change }))
    const show = async (kind: string) => t.note(`${kind}s`, (await t.quiet("GET", t.at(`/api/${kind}`))).map((x: any) => [x.id ?? x.name, x.description]))
    // A client hears of a change in a list that it has read.
    for (const kind of ["agent", "command", "skill"]) await show(kind)
    await sleep(500)
    const change = (name: string, kind: string, action: () => void) => t.step(name, async () => { await t.notice(`${kind}.updated`, async () => action()); await show(kind) })
    await change("an agent file", "agent", () => write(own("agents/one.md"), "---\ndescription: one\n---\nBe one"))
    await change("a changed agent file", "agent", () => write(own("agents/one.md"), "---\ndescription: another\n---\nBe one"))
    await change("an agent in the settings", "agent", () => settings({ agents: { helper: { description: "helps", system: "Help" } } }))
    await change("a command file", "command", () => write(own("commands/two.md"), "---\ndescription: two\n---\nDo two"))
    await change("no command file", "command", () => fs.rmSync(own("commands/two.md")))
    await change("a skill", "skill", () => write(own("skills/three/SKILL.md"), "---\nname: three\ndescription: third\n---\nThree"))
    await change("a skill in the folder of another program", "skill", () => write(t.file(".claude/skills/four/SKILL.md"), "---\nname: four\ndescription: fourth\n---\nFour"))
    await change("no skills", "skill", () => fs.rmSync(own("skills"), { recursive: true }))
    await sleep(500)
    await change("a skill again", "skill", () => write(own("skills/five/SKILL.md"), "---\nname: five\ndescription: fifth\n---\nFive"))
    await change("a model", "model", () => settings({ username: "x" }))
    await change("a provider", "provider", () => settings({ username: "y" }))
  }),

  scenario("git and files", async (t) => {
    const all = async () => { for (const p of ["vcs", "vcs/status", "vcs/branch", "vcs/base", "vcs/diff?mode=working"]) await t.call("GET", t.at(`/api/${p}`)) }
    await t.step("nothing changed", all)
    await t.step("changed, new and deleted files", async () => {
      fs.writeFileSync(t.file("b.txt"), "b\n"); t.server.git("add", "b.txt"); t.server.git("commit", "-q", "-m", "second")
      fs.writeFileSync(t.file("a.txt"), "one\nchanged\n"); fs.writeFileSync(t.file("new.txt"), "new\n"); fs.rmSync(t.file("b.txt")); await all()
    })
    await t.step("on a branch", async () => {
      await t.notice("vcs.branch.updated", async () => t.server.git("checkout", "-q", "-b", "work")); t.server.git("add", "-A"); t.server.git("commit", "-q", "-m", "third")
      await t.server.until("the branch", async () => JSON.stringify(await t.quiet("GET", t.at("/api/vcs"))).includes("work"))
      await all(); await t.call("GET", t.at("/api/vcs/diff?mode=branch"))
    })
    await t.step("find files", async () => {
      fs.mkdirSync(t.file("src/deep"), { recursive: true }); for (const f of ["src/main.ts", "src/deep/main.test.ts", "src/other.ts"]) fs.writeFileSync(t.file(f), "x\n")
      await t.server.until("the new files", async () => (await t.quiet("GET", t.at("/api/fs/find?query=other.ts"))).length)
      const names = async (q: string) => t.note(`find ${q}`, (await t.quiet("GET", t.at(`/api/fs/find?${q}`))).map((f: any) => f.path).sort())
      await names("query=main"); await names("query=main&type=file&limit=1"); await names("query=deep&type=directory"); await names("query=zzz")
      await t.call("GET", t.at("/api/fs/find?query=other.ts"))
    })
  }),
]
