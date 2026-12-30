// A scenario drives one fresh server through named steps. Each step records the HTTP replies and what the model was asked.
import os from "node:os"
import fs from "node:fs"
import path from "node:path"
import { Names } from "./normalize"
import { Short } from "./short"
import { freePort, Server, sleep, type Event, type Reply, type Target } from "./server"

export type Scenario = { name: string; config?: (server: Server) => Record<string, unknown>; run: (t: Context) => Promise<void>; bare?: boolean }
export const scenario = (name: string, run: Scenario["run"], config?: Scenario["config"]): Scenario => ({ name, run, config })

/** A scenario that needs no model, tools or accounts, so that a server which has none of them yet can already be compared. */
export const bare = (name: string, run: Scenario["run"], config?: Scenario["config"]): Scenario => ({ name, run, config, bare: true })

export class Context {
  readonly names: Names
  readonly short: Short
  private from = 0
  private asked = 0
  /** The endpoints that were called. */
  readonly used = new Set<string>()
  private readonly sent = new Map<string, string[]>()
  private readonly tools = new Map<string, string>()
  constructor(readonly server: Server) {
    // The recordings are a Mac's.
    const mac: [string, string][] = process.platform === "darwin" ? [] : [[`Platform: ${process.platform}`, "Platform: darwin"], ["Commands run on Linux", "Commands run on macOS"]]
    this.names = new Names([...mac, [process.env.PATH!, "<path>"], [os.hostname(), "<computer>"], [/\/tmp\/(opencode|thinkite)\b/g, "/tmp/<app>"], [/\/home\/(data|cache|state)\/(opencode|thinkite)\b/g, "/home/$1/<app>"], [server.root, "<root>"], [encodeURIComponent(server.root), "<root>"], [server.root.replace(/^\/private/, ""), "<root>"], [process.execPath, "<bun>"], [/"[^"]*\/thinkite" mcp/g, '"<program>" mcp']])
    this.short = new Short(this.names)
  }
  get project() {
    return this.server.project
  }
  get model() {
    return this.server.model
  }
  file = (name: string) => path.join(this.project, name)
  read = (name: string) => (fs.existsSync(this.file(name)) ? fs.readFileSync(this.file(name), "utf8") : undefined)

  /** A port that nobody uses. */
  async port() {
    const port = await freePort()
    this.names.port(port)
    return port
  }

  /** Adds the project (or another directory) to a URL that is answered per directory. */
  at(url: string, directory = this.project) {
    return `${url}${url.includes("?") ? "&" : "?"}location[directory]=${encodeURIComponent(directory)}`
  }
  /** A request that is recorded. */
  async call(method: string, url: string, send?: unknown): Promise<Reply> {
    const reply = await this.server.fetch(method, url, send)
    this.used.add(`${method} ${url}`)
    this.short.reply(`${method} ${decodeURIComponent(url)}`, send, reply.status, reply.body)
    return reply
  }
  /** A request with its own headers and raw body; records the reply's headers of interest as well. */
  async plain(what: string, method: string, url: string, headers: Record<string, string> = {}, body?: string, show: string[] = []) {
    // Its own connection: a server closes the one on which it refused an upgrade.
    const reply = await fetch(this.server.base + url, { method, headers, keepalive: false, signal: AbortSignal.timeout(20000), ...(body === undefined ? {} : { body }) })
    const text = await reply.text()
    this.note(what, { status: reply.status, body: tryJson(text), ...(show.length ? { headers: Object.fromEntries(show.map((h) => [h, h === "vary" ? reply.headers.get(h)?.toLowerCase().split(/, */).sort().join(", ") : reply.headers.get(h)])) } : {}) })
    this.used.add(`${method} ${url}`)
    return reply
  }
  /** A request that is only used to wait or to look something up. */
  async quiet(method: string, url: string, send?: unknown): Promise<any> {
    const reply = await this.server.fetch(method, url, send)
    this.used.add(`${method} ${url}`)
    if (reply.status >= 400) throw new Error(`${method} ${url}: ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`)
    return reply.body?.data ?? reply.body
  }
  /** Records a fact the replies do not show, such as a file's content. */
  note(what: string, value: unknown) {
    this.short.reply(`note: ${what}`, undefined, 0, value ?? null)
  }
  /** Requires a "read this list again" event after an action. */
  async notice(type: string, action: () => Promise<unknown>) {
    const from = this.server.events.length
    await action()
    await this.server.until(`the event ${type}`, () => this.server.events.slice(from).some((e) => e.type === type))
    this.note("announced", type)
  }
  async step(name: string, run: () => Promise<unknown>) {
    // Events travel on their own connection and may arrive just after the reply that ended the step before.
    await this.quietEvents()
    this.begin(name)
    try {
      await run()
      await this.quietEvents()
    } catch (error) {
      throw new Error(`step "${name}": ${error instanceof Error ? error.message : error}`)
    }
    this.end()
  }
  begin(name: string) {
    this.from = this.server.events.length
    this.asked = this.model.asked.length
    this.short.step(name)
  }
  /** Adds what the model was asked since the step began. */
  end() {
    const bySession = new Map<string, unknown[]>()
    for (const { session, kin, body, aborted } of this.model.asked.slice(this.asked)) {
      const { messages, tools, ...settings } = body
      const kind = `${session} ${tools?.length ? "turn" : "aside"}`
      const now = messages.map((m) => JSON.stringify(m)), before = this.sent.get(kind) ?? []
      let same = 0
      while (same < now.length && now[same] === before[same]) same++
      this.sent.set(kind, now)
      const offered = (tools ?? []).map((t) => t.function.name)
      const changed = offered.join() !== (this.tools.get(kind) ?? "")
      this.tools.set(kind, offered.join())
      if (!bySession.has(kind)) bySession.set(kind, [])
      bySession.get(kind)!.push({
        ...(before.length > same ? { takenBack: before.length - same } : {}),
        ...(before.length ? {} : { settings }),
        ...(kin ? { cacheOf: this.names.text(kin) } : {}),
        ...(changed ? { tools: offered } : {}),
        ...(aborted ? { aborted } : {}),
        // The system prompt and the tool texts are recorded once, by the "model request" scenario.
        messages: messages.slice(same).map((m) => (m.role === "system" ? { role: m.role, content: "<system>" } : m)),
      })
    }
    // Session IDs count down, so the oldest session sorts last.
    for (const kind of [...bySession.keys()].sort().reverse()) for (const request of bySession.get(kind)!) this.short.asked(kind, request)
  }
  /** Records the events of a session since the step began. */
  async heard(id: string) {
    await this.quietEvents()
    const pieces: Event[] = []
    // How often a tool reports progress depends on its speed, and how a reply is cut into pieces on the network.
    for (const event of this.server.events.slice(this.from).filter((e) => e.data?.sessionID === id && !e.type.endsWith(".progress"))) {
      const last = pieces.at(-1), part = typeof event.data.delta === "string" ? "delta" : "text"
      if (last?.type === event.type && event.type.endsWith(".delta")) last.data = { ...last.data, [part]: last.data[part] + event.data[part] }
      else pieces.push({ ...event })
    }
    pieces.forEach(this.short.event)
  }
  /** Waits until no event has arrived for a while. */
  async quietEvents(ms = 200) {
    for (let last = -1, since = Date.now(); Date.now() - since < ms; await sleep(20))
      if (this.server.events.length !== last) [last, since] = [this.server.events.length, Date.now()]
  }
  // ---- short names for what most scenarios do ----
  async session(title = "test", extra: object = {}): Promise<string> {
    const id = (await this.call("POST", "/api/session", { title, model: { providerID: "fake", id: "fake" }, location: { directory: this.project }, ...extra })).body.data.id
    await this.server.until("the event of the new session", () => this.server.events.some((e) => e.type === "session.created" && e.data?.sessionID === id))
    return id
  }
  /** Sends a message. The reply only repeats it. */
  async say(id: string, text: string, extra: object = {}) {
    const url = `/api/session/${id}/prompt`, reply = await this.server.fetch("POST", url, { text, ...extra })
    this.used.add(`POST ${url}`)
    this.short.reply(`say to ${id}`, { text, ...extra }, reply.status, reply.status < 400 ? undefined : reply.body)
    return reply.body?.data
  }
  history = (id: string) => this.call("GET", `/api/session/${id}/message?order=asc&limit=100`)
  messages = (id: string): Promise<any[]> => this.quiet("GET", `/api/session/${id}/message?order=asc&limit=100`)
  active = async (id: string) => id in (await this.quiet("GET", "/api/session/active"))
  async idle(id: string) {
    await this.server.until(`${this.names.text(id)} to be idle`, async () => {
      await this.quiet("POST", `/api/experimental/session/${id}/wait`)
      return !(await this.active(id))
    }, 25000)
    // The reply can overtake the events, so wait until the turn's last event is here as well.
    await this.server.until("the event that ends the turn", () => /started$/.test(this.server.events.findLast((e) => e.type.startsWith("session.execution.") && e.data?.sessionID === id)?.type ?? "") === false)
  }
  /** Waits for the report of work in the background, and for the agent's answer to it. `known`: so many came before. */
  async reported(id: string, word = "", known = 0) {
    await this.server.until("the answer to the report", async () => {
      const messages = await this.messages(id), report = messages.filter((m) => m.type === "synthetic" && JSON.stringify(m).includes(word))[known]
      return report && messages.slice(messages.indexOf(report)).some((m) => m.type === "idle")
    })
    await this.idle(id)
  }
  permission = (id: string): Promise<any> => this.server.until("a permission request", async () => (await this.quiet("GET", `/api/session/${id}/permission`))[0])
  form = (id: string): Promise<any> => this.server.until("a form", async () => (await this.quiet("GET", `/api/session/${id}/form`))[0])
  answer = (id: string, request: { id: string }, decision: string, message?: string) =>
    this.call("POST", `/api/session/${id}/permission/${request.id}/reply`, { decision, ...(message ? { message } : {}) })
  /** Prompts, allows the one command that asks, and waits for the end. */
  async run(id: string, text: string) {
    await this.say(id, text)
    await this.answer(id, await this.permission(id), "once")
    await this.idle(id)
  }
  streaming = (id: string) => this.server.until("the reply to start", () => this.server.events.slice(this.from).some((e) => e.type === "session.text.delta" && e.data?.sessionID === id))
  seen = (word: string) => this.model.asked.some((a) => a.last.includes(word))
}
function tryJson(value: string) {
  try { return JSON.parse(value) } catch { return value }
}

export async function runScenario(s: Scenario, target: Target, options: { keep: boolean; used: Set<string> }) {
  const server = new Server(target)
  server.bare = s.bare ?? false
  if (s.config) Object.assign(server.config, s.config(server))
  const t = new Context(server)
  let ok = false
  try {
    await server.start()
    await s.run(t)
    await server.kill("SIGTERM")
    for (const u of t.used) options.used.add(u)
    ok = true
    return t.short.lines.join("\n").trim() + "\n"
  } catch (error) {
    const last = server.log().split("\n").filter((l) => /error|fail/i.test(l)).slice(-5).join("\n")
    throw new Error(`${error instanceof Error ? error.message : error}\n  kept: ${server.root}${last ? `\n  server log: ${last}` : ""}`)
  } finally {
    await server.close(options.keep || !ok)
  }
}
