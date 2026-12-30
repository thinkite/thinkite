// Checks the browser tools with a real browser.
//   THINKITE_BROWSER=<blood-browser or Chrome> bun conformance/browser.ts target/debug/thinkite [part of a name]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./lib/model"

const [program, only = ""] = process.argv.slice(2)
const browser = process.env.THINKITE_BROWSER && path.resolve(process.env.THINKITE_BROWSER)
if (!program || !browser) throw new Error("which program, and which THINKITE_BROWSER?")

const PAGE = `<!doctype html><title>Shop</title><h1>Shop</h1><button onclick="n.dataset.count = n.textContent = Number(n.textContent) + 1; console.log('clicked')">Add</button>
<output id="n">0</output><label>Name <input id="name"></label><a href="/other" target="_blank">Other</a><script>console.error("from the start")</script>`
const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => new Response(new URL(request.url).pathname === "/other" ? "<title>Other</title>There" : PAGE, { headers: { "content-type": "text/html" } }) })

/** A folder with settings of its own, and a model that does what it is told. */
class Place {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "browser-")))
  readonly model = new Model()
  readonly state = path.join(this.root, "xdg-STATE/thinkite")
  constructor(readonly settings: Record<string, unknown> = {}) {
    fs.mkdirSync(path.join(this.root, "config"))
    const fake = { name: "Fake", capabilities: { tools: true, input: ["text", "image"] }, limit: { context: 100000, output: 8000 } }
    fs.writeFileSync(path.join(this.root, "config/thinkite.json"), JSON.stringify({
      model: "fake/fake",
      providers: { fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: this.model.url, apiKey: "x" }, models: { fake } } },
      ...settings,
    }))
  }
  async start(prompt: string, more: Record<string, string> = {}) {
    const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, path.join(this.root, `xdg-${name}`)]))
    return Bun.spawn([path.resolve(program!), "run", "--auto", "--format", "json", prompt], {
      cwd: this.root, stdin: "ignore", stdout: "pipe", stderr: "inherit",
      env: { PATH: process.env.PATH!, HOME: this.root, TMPDIR: this.root, ...dirs, THINKITE_CONFIG_DIR: path.join(this.root, "config"), THINKITE_DISABLE_MODELS_FETCH: "1", THINKITE_BROWSER: browser!, ...more },
    })
  }
  /** Runs a script, and returns what it does. */
  async script(code: string, more?: Record<string, string>) {
    const child = await this.start(`DO execute ${JSON.stringify({ code })}`, more)
    const lines = (await new Response(child.stdout).text()).trim().split("\n").map((line) => JSON.parse(line))
    const { state } = lines.find((line) => line.type === "tool_use").part
    if (state.status !== "completed") throw new Error(state.error)
    try { return JSON.parse(state.output) } catch { return state.output }
  }
  close() {
    this.model.stop()
    fs.rmSync(this.root, { recursive: true, force: true })
  }
}

function same(got: unknown, wanted: unknown, what: string) {
  if (!Bun.deepEquals(got, wanted)) throw new Error(`${what}: ${JSON.stringify(got)?.slice(0, 900)} and not ${JSON.stringify(wanted)}`)
}
const caught = (call: string) => `(await (async () => { try { return await ${call} } catch (error) { return String(error.message ?? error) } })())`
const alive = (root: string) => Bun.spawnSync(["pgrep", "-f", `user-data-dir=${root}`]).stdout.toString().trim() !== ""

const checks: Record<string, (place: Place) => Promise<void>> = {
  async "a page that one builds"(place) {
    const got = await place.script(`
      const { tab, title, page: first } = await tools.browse.navigate({ url: "${site.url}" })
      const before = await tools.browse.snapshot({ tab })
      await tools.browse.click({ tab, selector: "button" })
      await tools.browse.fill({ tab, selector: "#name", value: "Ada" })
      const page = await tools.browse.eval({ tab, expression: "[n.textContent, document.querySelector('#name').value]" })
      const logged = await tools.browse.console({ tab, action: "read" })
      await tools.browse.emulate({ tab, viewport: { width: 390, height: 844 } })
      const width = await tools.browse.eval({ tab, expression: "innerWidth" })
      const { tabs } = await tools.browse.tabs({})
      await tools.browse.tabs({ action: "close", tab })
      return { title, first, before: JSON.stringify(before), page, logged: JSON.stringify(logged), width, tabs, after: await tools.browse.tabs({}) }`)
    // A busy computer may need more than the second that browse gives this; then it says so.
    same([got.title, "browser" in got.tabs[0], /button.*Add/.test(got.before), /button.*Add|^not read: /.test(got.first)], ["Shop", false, true, true], "the page")
    same(got.page, '["1","Ada"]', "what was done")
    same(["from the start", "clicked"].map((text) => got.logged.includes(text)), [true, true], "the console")
    same([Number(got.width), got.tabs.length, got.tabs[0].title, got.after], [390, 1, "Shop", { tabs: [] }], "tabs")
    same(alive(place.root), false, "it is still there")
  },
  async "a subagent works in the tabs of its parent"(place) {
    const got = await place.script(`
      const { tab } = await tools.browse.navigate({ url: "${site.url}" })
      const code = 'await tools.browse.click({ tab: ' + tab + ', selector: "button" })'
      await tools.subagent({ agent: "general", description: "Click", prompt: "DO execute " + JSON.stringify({ code }) })
      // It works in the background.
      await tools.browse.wait_for({ tab, selector: "[data-count='1']" })
      return Number(await tools.browse.eval({ tab, expression: "Number(n.textContent)" }))`)
    same(got, 1, "clicks")
  },
  async "a tab that a page opens"(place) {
    const got = await place.script(`
      const { tab } = await tools.browse.navigate({ url: "${site.url}" })
      await tools.browse.click({ tab, selector: "a" })
      for (let i = 0; i < 40; i++) {
        const { tabs } = await tools.browse.tabs({})
        if (tabs[1]?.title === "Other") return tabs.length
        await tools.browse.wait_for({ tab, ms: 50 })
      }`)
    same(got, 2, "tabs")
  },
  async "the web is not for it"(place) {
    const got = await place.script(`return ${caught(`tools.browse.navigate({ url: "https://example.com" })`)}`)
    same([/only opens pages of this computer/.test(got), got.includes('browser: "user"')], [true, true], "what it says")
  },
  async "the user's is not connected"(place) {
    const navigate = caught(`tools.browse.navigate({ url: "${site.url}", browser: "user" })`)
    same(/not connected.*without `browser`.*extension/s.test(await place.script(`return ${navigate}`)), true, "no app")
    fs.mkdirSync(place.state, { recursive: true })
    fs.writeFileSync(path.join(place.state, "browser.json"), JSON.stringify({ allowed: false }))
    same(/turned it off/.test(await place.script(`return ${navigate}`)), true, "turned off")
  },
  async "the user's"(place) {
    // A browser of its own speaks as the app does for that of the user.
    const profile = path.join(place.root, "user")
    const users = Bun.spawn([browser!, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" })
    let said = ""
    for await (const part of users.stderr) if (/listening on (\S+)/.test((said += new TextDecoder().decode(part)))) break
    fs.mkdirSync(place.state, { recursive: true })
    fs.writeFileSync(path.join(place.state, "browser.json"), JSON.stringify({ address: /listening on (\S+)/.exec(said)![1] }))
    try {
      const got = await place.script(`
        const own = await tools.browse.navigate({ url: "${site.url}" })
        const { tab, title, browser } = await tools.browse.navigate({ url: "${site.url}", browser: "user" })
        await tools.browse.click({ tab, selector: "button" })
        const count = (tab) => tools.browse.eval({ tab, expression: "Number(n.textContent)" })
        const theirCount = await count(tab)
        const mine = (await tools.browse.tabs({})).tabs
        const theirs = (await tools.browse.tabs({ browser: "user" })).tabs
        const phone = ${caught("tools.browse.emulate({ tab, viewport: { width: 390, height: 844 } })")}
        await tools.browse.tabs({ action: "close", tab })
        return { title, browser, counts: [await count(own.tab), theirCount], mine, theirs, phone, left: (await tools.browse.tabs({ browser: "user" })).tabs.length }`)
      same([got.title, got.browser, got.counts.map(Number)], ["Shop", "user", [0, 1]], "the page")
      same([got.mine.length, got.theirs.length, got.theirs.at(-1).browser, got.left], [1, 2, "user", 1], "tabs")
      same(/stay as they are/.test(got.phone), true, "emulate")
    } finally {
      users.kill()
    }
  },
  async "it ends when the server is killed"(place) {
    const child = await place.start(`DO execute ${JSON.stringify({ code: `const { tab } = await tools.browse.navigate({ url: "${site.url}" }); await tools.browse.wait_for({ tab, ms: 20000 })` })}`)
    for (let i = 0; i < 100 && !alive(place.root); i++) await Bun.sleep(100)
    await Bun.sleep(500)
    same(alive(place.root), true, "it runs")
    child.kill("SIGKILL")
    for (let i = 0; i < 50 && alive(place.root); i++) await Bun.sleep(100)
    same(alive(place.root), false, "it is still there")
  },
  async "without it there are no tools"(place) {
    const got = await place.script(`return ${caught("tools.browse.tabs({})")}`, { THINKITE_BROWSER: "/nowhere" })
    same([got.startsWith("Unknown tool"), JSON.stringify(place.model.asked).includes("browse")], [true, true], "tools")
  },
}

let failed = 0
await Promise.all(Object.entries(checks).filter(([name]) => name.includes(only)).map(async ([name, check]) => {
  const place = new Place()
  try {
    await check(place)
    console.log(`ok      ${name}`)
  } catch (error) {
    failed++
    console.log(`FAILED  ${name}: ${(error as Error).message}`)
  }
  place.close()
}))
site.stop(true)
process.exit(failed ? 1 : 0)
