// A scenario drives one fresh server through named steps. Each step records what a client can see: the HTTP replies, the
// events, and what the model was asked. After the last step the database is recorded too.
import os from "node:os"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { anonymous, Names } from "./normalize"
import { Server, sleep, type Event, type Reply, type Target } from "./server"

export type Scenario = { name: string; config?: (server: Server) => Record<string, unknown>; run: (t: Context) => Promise<void>; database: boolean; bare?: boolean }
/** `database: false` leaves the rows out, for scenarios in which the order of things is chance. */
export const scenario = (name: string, run: Scenario["run"], config?: Scenario["config"], database = true): Scenario => ({ name, run, config, database })

/** A scenario that needs no model, tools or accounts, so that a server which has none of them yet can already be compared. */
export const bare = (name: string, run: Scenario["run"], config?: Scenario["config"]): Scenario => ({ name, run, config, database: true, bare: true })

/** Notices that only say "read this list again". How many arrive, and when,
 *  depends on timing, so they are left out unless a step asks for one with `notice`. */
const NOTICE = /^(provider|model|project|agent|command|skill|integration|websearch|plugin|config|worktree|mcp\.tools|mcp\.status|lsp)\.|^(vcs\.branch\.updated|server\.connected|server\.heartbeat)$/
/** Tables that hold no behaviour: the schema's own history, and the counter behind event numbers. */
const SKIP_TABLES = /^(_|sqlite_|migration|__drizzle|data_migration)/

type Call = { do: string; send?: unknown; status: number; got: unknown }
type Step = { step: string; calls: Call[]; events?: Record<string, unknown[]>; model?: unknown[] }

export class Context {
  readonly steps: Step[] = []
  readonly names: Names
  private calls: Call[] = []
  private from = 0
  private asked = 0
  /** Endpoints called without recording the whole reply. */
  readonly used = new Set<string>()
  private readonly sent = new Map<string, string[]>()
  private readonly tools = new Map<string, string>()
  constructor(readonly server: Server) {
    // The recordings are a Mac's.
    const mac: [string, string][] = process.platform === "darwin" ? [] : [[`Platform: ${process.platform}`, "Platform: darwin"], ["Commands run on Linux", "Commands run on macOS"]]
    this.names = new Names([...mac, [process.env.PATH!, "<path>"], [os.hostname(), "<computer>"], [/\/tmp\/(opencode|thinkite)\b/g, "/tmp/<app>"], [/\/home\/(data|cache|state)\/(opencode|thinkite)\b/g, "/home/$1/<app>"], [server.root, "<root>"], [encodeURIComponent(server.root), "<root>"], [server.root.replace(/^\/private/, ""), "<root>"], [process.execPath, "<bun>"], [/"[^"]*\/thinkite" mcp/g, '"<program>" mcp']])
  }
  get project() {
    return this.server.project
  }
  get model() {
    return this.server.model
  }
  file = (name: string) => path.join(this.project, name)
  read = (name: string) => (fs.existsSync(this.file(name)) ? fs.readFileSync(this.file(name), "utf8") : undefined)

  /** Adds the project (or another directory) to a URL that is answered per directory. */
  at(url: string, directory = this.project) {
    return `${url}${url.includes("?") ? "&" : "?"}location[directory]=${encodeURIComponent(directory)}`
  }
  /** A request that is recorded. */
  async call(method: string, url: string, send?: unknown): Promise<Reply> {
    const reply = await this.server.fetch(method, url, send)
    this.calls.push({ do: `${method} ${decodeURIComponent(url)}`, ...(send === undefined ? {} : { send }), status: reply.status, got: reply.body })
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
    this.calls.push({ do: `note: ${what}`, status: 0, got: value ?? null })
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
    this.begin()
    try {
      await run()
      await this.quietEvents()
    } catch (error) {
      throw new Error(`step "${name}": ${error instanceof Error ? error.message : error}`)
    }
    this.end(name)
  }
  begin() {
    this.from = this.server.events.length
    this.asked = this.model.asked.length
    this.calls = []
  }
  /** Closes a step; `whole` adds the events and what the model was asked. */
  end(step: string, whole = true) {
    const calls = this.calls.map((c) => ({ do: this.names.text(c.do), ...(c.send === undefined ? {} : { send: this.names.value(c.send) }), status: c.status, got: this.names.value(c.got) }))
    this.steps.push({ step, calls, ...(whole ? { events: this.eventsSince(this.from), model: this.askedSince(this.asked) } : {}) })
  }
  /** Waits until no event has arrived for a while. */
  async quietEvents(ms = 200) {
    for (let last = -1, since = Date.now(); Date.now() - since < ms; await sleep(20))
      if (this.server.events.length !== last) [last, since] = [this.server.events.length, Date.now()]
  }
  private eventsSince(from: number) {
    const bySession = new Map<string, Event[]>()
    for (const event of this.server.events.slice(from)) {
      if (NOTICE.test(event.type)) continue
      const d = event.data ?? {}
      const owner = d.sessionID ?? d.form?.sessionID ?? d.info?.sessionID ?? ""
      if (!bySession.has(owner)) bySession.set(owner, [])
      bySession.get(owner)!.push(event)
    }
    // Session IDs count down, so the oldest session sorts last.
    const owners = [...bySession.keys()].sort().reverse()
    const out: Record<string, unknown[]> = {}
    for (const owner of owners) {
      // How often a tool reports progress depends on its speed; one scenario checks that it does.
      const list = bySession.get(owner)!.filter((e) => !e.type.endsWith(".progress")).map(({ id, ...event }) => event)
      const merged: Event[] = []
      for (const event of list) {
        const last = merged.at(-1)
        // How a reply is cut into pieces is up to the network; the joined text is not.
        const part = typeof event.data?.delta === "string" ? "delta" : "text"
        if (last?.type === event.type && /\.delta$/.test(event.type)) {
          last.data = { ...last.data, [part]: last.data[part] + event.data[part] }
        }
        else merged.push(event)
      }
      // How many pieces of a slow reply arrive before it is stopped is a matter of time: only the first one counts.
      const pieces = new Set<string>()
      const named = merged.map((e) => this.names.value(e)).filter((e) => {
        const text = JSON.stringify(e)
        return !text.includes('"delta":"<words>"') || (!pieces.has(text) && pieces.add(text))
      })
      out[owner ? this.names.text(owner) : "server"] = owner ? named : named.map((e) => JSON.stringify(e)).sort().map((e) => JSON.parse(e))
    }
    return out
  }
  private askedSince(from: number) {
    const bySession = new Map<string, unknown[]>()
    for (const { session, kin, body, aborted } of this.model.asked.slice(from)) {
      const { messages, tools, ...rest } = body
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
        ...(before.length ? { sameAsBefore: same, droppedFromBefore: before.length - same } : { settings: rest }),
        ...(kin ? { cacheOf: kin } : {}),
        ...(changed ? { tools: offered } : {}),
        // The system prompt and the tool texts are recorded once, by the "model request" scenario.
        messages: messages.slice(same).map((m) => (m.role === "system" ? { role: m.role, characters: "<system>" } : m)),
        ...(aborted ? { aborted } : {}),
      })
    }
    return [...bySession.keys()].sort().reverse().map((kind) => ({ from: this.names.text(kind), requests: this.names.value(bySession.get(kind)) }))
  }
  finish(withDatabase: boolean) {
    return { steps: this.steps, ...(withDatabase ? { database: this.rows() } : {}) }
  }
  private rows() {
    if (!fs.existsSync(this.server.database)) return "no database at the given path"
    const db = new Database(this.server.database, { readwrite: true })
    try {
      const tables = (db.query("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((t) => t.name).filter((n) => !SKIP_TABLES.test(n))
      const out: Record<string, unknown[]> = {}
      for (const table of tables) {
        // After an account is removed, the original opens its own settings folder as if it were a project.
        const isOwn = (row: Record<string, unknown>) => table === "project" && String(row.worktree).endsWith("/home/config")
        // The tools a server had last time are kept in whatever form a server likes.
        const isCache = (row: Record<string, unknown>) => table === "kv" && String(row.key).startsWith("mcp/tools/")
        const rows = (db.query(`select * from "${table}"`).all() as Record<string, unknown>[]).filter((row) => !isOwn(row) && !isCache(row)).map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? `<${v.length} bytes>` : typeof v === "string" && /^[[{]/.test(v) ? tryJson(v) : v])))
        if (!rows.length) continue
        // Rows are put in an order that random IDs cannot change, and only then are the IDs named.
        const keyed = rows.map((row) => ({ row, key: anonymous(JSON.stringify(row)), session: String(row.session_id ?? ""), id: JSON.stringify(row), rank: this.names.rank(JSON.stringify(row)) }))
        out[table] = keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.session !== b.session ? (a.session > b.session ? -1 : 1) : a.rank !== b.rank ? a.rank - b.rank : a.id < b.id ? -1 : 1)).map(({ row }) => this.names.value(row))
      }
      return out
    } finally {
      db.close()
    }
  }

  // ---- short names for what most scenarios do ----
  async session(title = "test", extra: object = {}): Promise<string> {
    const id = (await this.call("POST", "/api/session", { title, model: { providerID: "fake", id: "fake" }, location: { directory: this.project }, ...extra })).body.data.id
    await this.server.until("the event of the new session", () => this.server.events.some((e) => e.type === "session.created" && e.data?.sessionID === id))
    return id
  }
  say = async (id: string, text: string, extra: object = {}) => (await this.call("POST", `/api/session/${id}/prompt`, { text, ...extra })).body?.data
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

export async function runScenario(s: Scenario, target: Target, options: { database: boolean; keep: boolean; used: Set<string> }) {
  const server = new Server(target)
  server.bare = s.bare ?? false
  if (s.config) Object.assign(server.config, s.config(server))
  const t = new Context(server)
  let ok = false
  try {
    await server.start()
    await s.run(t)
    await server.kill("SIGTERM")
    const result = t.finish(options.database && s.database)
    for (const u of t.used) options.used.add(u)
    ok = true
    return result
  } catch (error) {
    const last = server.log().split("\n").filter((l) => /error|fail/i.test(l)).slice(-5).join("\n")
    throw new Error(`${error instanceof Error ? error.message : error}\n  kept: ${server.root}${last ? `\n  server log: ${last}` : ""}`)
  } finally {
    await server.close(options.keep || !ok)
  }
}
