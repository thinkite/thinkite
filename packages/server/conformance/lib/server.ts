// Starts the server under test as a separate process and talks to it over HTTP only.
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./model"

/** How to start the server. `command` runs in a shell; {port} is replaced. `prefix` names its environment variables. */
export type Target = { command: string; prefix: string }
export type Reply = { status: number; type: string; body: any }
export type Event = { type: string; data?: any; [key: string]: any }
export const sleep = (ms: number) => Bun.sleep(ms)

const PASSWORD = "check"
/** On macOS `/usr/bin/git` first asks Xcode where git is. It remembers the answer in the temporary folder, but every test has its own. */
const PATH = (() => {
  if (process.platform !== "darwin") return process.env.PATH
  const git = Bun.spawnSync(["xcrun", "-f", "git"]).stdout.toString().trim()
  return git ? `${path.dirname(git)}:${process.env.PATH}` : process.env.PATH
})()
let ports = 0
// Ports are handed out by the system, but two scenarios must not be given the same one before their servers bind it.
const taken = new Set<number>()
export async function freePort(): Promise<number> {
  for (;;) {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
    const port = probe.port!
    await probe.stop(true)
    if (!taken.has(port)) return taken.add(port), port
    if (ports++ > 100) throw new Error("no free port")
  }
}

export class Server {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "conformance-")))
  readonly home = path.join(this.root, "home")
  readonly project = path.join(this.root, "project")
  readonly database = path.join(this.root, "server.db")
  readonly model = new Model()
  readonly events: Event[] = []
  port = 0
  /** Starts without waiting for commands, integrations and providers. */
  bare = false
  child: ChildProcess | undefined
  private feed: AbortController | undefined
  constructor(readonly target: Target, readonly config: Record<string, unknown> = {}) {
    for (const dir of [path.join(this.home, "config"), this.project]) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(this.project, "a.txt"), "one\ntwo\n")
    this.git("init", "-q", "-b", "main")
    this.git("add", ".")
    this.git("commit", "-q", "-m", "first")
  }
  git(...args: string[]) {
    const date = "2026-01-01T00:00:00Z"
    return Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: this.project, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: "/dev/null" } }).stdout.toString()
  }
  get base() {
    return `http://127.0.0.1:${this.port}`
  }
  /** What its files with settings are called. */
  get app() {
    return this.target.prefix === "OPENCODE" ? "opencode" : "thinkite"
  }
  readonly headers = { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}` }

  async start() {
    if (this.port) {
      // While the server was down, a connection of another test may have been given its port. That does not last.
      for (let left = 5; ; left--) {
        try { return await this.launch() } catch (error) { if (!left || !/address already in use|EADDRINUSE/i.test(String(error))) throw error; await sleep(1000) }
      }
    }
    // Another program may take the port before the server does, so the first start gets three tries.
    for (let left = 2; ; left--) {
      this.port = await freePort()
      try { return await this.launch() } catch (error) { if (!left || !(error as { fatal?: boolean }).fatal) throw error }
    }
  }
  private async launch() {
    const model = { name: "Fake", capabilities: { tools: true }, limit: { context: 100000, output: 8000 } }
    fs.writeFileSync(
      path.join(this.home, `config/${this.app}.json`),
      JSON.stringify({
        model: "fake/fake",
        small_model: "fake/fake",
        providers: { fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: this.model.url, apiKey: "x" }, models: { fake: model, other: { ...model, name: "Other" } } } },
        permissions: [{ action: "shell", resource: "*", effect: "ask" }],
        ...this.config,
      }),
    )
    const { prefix, command } = this.target
    const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((n) => [`XDG_${n}_HOME`, path.join(this.home, n.toLowerCase())]))
    const log = fs.openSync(path.join(this.root, "server.log"), "a")
    this.child = spawn("/bin/sh", ["-c", `exec ${command.replaceAll("{port}", String(this.port))}`], {
      cwd: this.project,
      stdio: ["ignore", log, log],
      env: {
        PATH, SHELL: "/bin/sh", TMPDIR: this.tmp(), LANG: "en_US.UTF-8", HOME: this.home, GIT_CONFIG_GLOBAL: "/dev/null", ...dirs,
        [`${prefix}_CONFIG_DIR`]: path.join(this.home, "config"),
        [`${prefix}_DB`]: this.database,
        [`${prefix}_SERVER_PASSWORD`]: PASSWORD,
        [`${prefix}_DISABLE_MODELS_FETCH`]: "1",
      },
    })
    fs.closeSync(log)
    await this.until("the server to start", async () => {
      if (this.child!.exitCode !== null) throw Object.assign(new Error(`the server exited with ${this.child!.exitCode}:\n${this.log().slice(-2000)}`), { fatal: true })
      return (await this.fetch("GET", "/api/info")).status === 200
    }, 60000)
    this.listen()
    await this.until("the event feed", () => this.events.some((e) => e.type === "server.connected"))
    if (!this.bare) await this.ready(this.project)
  }
  /** A directory is ready once its commands are there and its list of integrations stops growing. */
  async ready(directory: string) {
    const at = `?location[directory]=${encodeURIComponent(directory)}`
    let before = -1, same = 0
    await this.until("the directory to be ready", async () => {
      const [commands, integrations, providers] = await Promise.all(["command", "integration", "provider"].map((p) => this.fetch("GET", `/api/${p}${at}`)))
      const count = integrations!.body.data.length
      same = count === before && commands!.body.data.length && providers!.body.data.length ? same + 1 : 0
      before = count
      await sleep(100)
      return same >= 3
    }, 30000)
  }
  private tmp() {
    const dir = path.join(this.root, "tmp")
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  log() {
    return fs.readFileSync(path.join(this.root, "server.log"), "utf8")
  }
  private listen() {
    this.feed?.abort()
    const feed = (this.feed = new AbortController())
    this.events.length = 0
    void (async () => {
      const response = await fetch(`${this.base}/api/event`, { headers: this.headers, signal: feed.signal })
      const decoder = new TextDecoder()
      let buffer = ""
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(bytes, { stream: true })
        for (let end; (end = buffer.indexOf("\n\n")) >= 0; buffer = buffer.slice(end + 2)) {
          const data = buffer.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n")
          if (data) this.events.push(JSON.parse(data))
        }
      }
    })().catch(() => {})
  }
  async fetch(method: string, url: string, body?: unknown): Promise<Reply> {
    const response = await fetch(this.base + url, {
      method,
      signal: AbortSignal.timeout(20000),
      headers: { ...this.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch((error) => {
      throw error.name === "TimeoutError" ? new Error(`no answer in 20 s: ${method} ${url} ${JSON.stringify(body) ?? ""}`) : error
    })
    const raw = await response.text()
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!
    return { status: response.status, type, body: type.includes("json") && raw ? JSON.parse(raw) : raw }
  }
  async until<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, ms = 15000): Promise<T> {
    const end = Date.now() + ms
    let failure: unknown
    while (Date.now() < end) {
      try {
        const value = await check()
        if (value) return value
      } catch (error) {
        if ((error as { fatal?: boolean }).fatal) throw error
        failure = error
      }
      await sleep(20)
    }
    throw new Error(`waited ${ms} ms for ${what}${failure ? ` (${failure})` : ""}`)
  }
  /** Ends the process with a signal and waits until it is gone. */
  async kill(signal: "SIGTERM" | "SIGKILL") {
    const child = this.child
    this.feed?.abort()
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const gone = new Promise((done) => child.once("exit", done))
    child.kill(signal)
    if (!(await Promise.race([gone.then(() => true), sleep(8000)]))) {
      child.kill("SIGKILL")
      await gone
      throw new Error(`the server did not exit within 8 s of ${signal}`)
    }
  }
  /** Processes started below this server's folder that are still running. */
  processes(word = this.root): string[] {
    return Bun.spawnSync(["pgrep", "-fl", word]).stdout.toString().trim().split("\n").filter(Boolean)
  }
  async close(keep = false) {
    await this.kill("SIGTERM").catch(() => {})
    this.model.stop()
    Bun.spawnSync(["pkill", "-KILL", "-f", this.root])
    if (!keep) fs.rmSync(this.root, { recursive: true, force: true })
  }
}
