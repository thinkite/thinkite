// `thinkite mcp`: tool servers on the command line, with a remote server that wants a login and a browser that is a script.
//   bun conformance/mcp.ts target/debug/thinkite
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { remoteMcp } from "./lib/mcp"

const program = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"))), project = `${home}/project`, remote = remoteMcp(), other = remoteMcp()
fs.mkdirSync(`${home}/bin`); fs.mkdirSync(`${project}/.thinkite`, { recursive: true })
// Writes down where it should go, instead of a browser.
for (const name of ["open", "xdg-open"]) fs.writeFileSync(`${home}/bin/${name}`, `#!/bin/sh\necho "$1" > "${home}/opened.tmp" && mv "${home}/opened.tmp" "${home}/opened"\n`, { mode: 0o755 })
const settings = (servers: object) => fs.writeFileSync(`${project}/.thinkite/thinkite.json`, JSON.stringify({ mcp: { servers } }))
const docs = { type: "remote", url: remote.url }, broken = { type: "local", command: ["no-such-program"] }
settings({ docs, broken })
const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`]))
const env = { PATH: `${home}/bin:${process.env.PATH}`, HOME: home, SHELL: "/bin/sh", TMPDIR: os.tmpdir(), ...dirs, THINKITE_DISABLE_MODELS_FETCH: "1" }

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 900)) }
async function until<T>(what: string, is: () => T | Promise<T>) {
  for (const end = Date.now() + 15000; Date.now() < end; await Bun.sleep(20)) { const value = await is(); if (value) return value }
  throw new Error(`waited in vain for ${what}`)
}
const start = (args: string[], cwd = project) => Bun.spawn([program, "mcp", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
async function end(child: ReturnType<typeof start>) {
  const late = setTimeout(() => child.kill(9), 20000), [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(late); return { code, said: out + err }
}
const mcp = (...args: string[]) => end(start(args))
const opened = async () => { const url = await until("the browser", () => fs.existsSync(`${home}/opened`) && fs.readFileSync(`${home}/opened`, "utf8").trim()); fs.rmSync(`${home}/opened`); return new URL(url as string) }
const back = (url: URL, code: string) => { const to = new URL(url.searchParams.get("redirect_uri")!); to.searchParams.set("code", code); to.searchParams.set("state", url.searchParams.get("state")!); return to }
async function auth(code: string, ...args: string[]) { const child = start(["auth", ...args]); await fetch(back(await opened(), code)); return end(child) }

let server: Bun.Subprocess | undefined
try {
  let said = await mcp("list"); check("without a server it says so", said.code === 1 && said.said.includes("does not run"), said)
  server = Bun.spawn([program, "serve", "--port", "0"], { cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  await until("the server", () => fs.existsSync(`${home}/state/thinkite/service.json`)); await until("an answer", async () => !(await mcp("list")).code)

  said = await mcp("list")
  check("the list waits until the servers have started or failed", said.said.includes("! docs    needs a sign-in: thinkite mcp auth docs") && /✗ broken  failed: ./.test(said.said), said)
  said = await end(start(["list"], home)); check("another folder has other servers", said.code === 0 && said.said.includes("no MCP servers"), said)
  said = await auth("bad", "docs"); check("a login that is refused", said.code === 1 && said.said.includes("the sign-in failed"), said)
  said = await auth("good"); check("the only one that waits needs no name", said.code === 0 && said.said.includes("docs is connected"), said)
  said = await mcp("list"); check("and it is connected", said.said.includes("✓ docs    connected"), said)
  said = await mcp("auth"); check("then nobody waits", said.code === 1 && said.said.includes("no server waits"), said)
  said = await auth("bad", "docs"); check("an earlier login survives one that fails", said.code === 1 && (await mcp("list")).said.includes("✓ docs"), said)
  said = await auth("good", "docs"); check("signing in again", said.code === 0, said)
  said = await mcp("logout", "docs"); check("leaves one login, which can be forgotten", said.code === 0 && said.said.includes("forgotten"), said)
  await until("the server to notice", async () => (await mcp("list")).said.includes("! docs")); check("and then it is needed again", true)
  said = await mcp("logout", "docs"); check("only once", said.code === 0 && said.said.includes("no sign-in"), said)
  for (const command of ["auth", "logout"]) { said = await mcp(command, "nobody"); check(`${command} of a server that does not exist`, said.code === 1 && said.said.includes("no MCP server called nobody"), said) }
  said = await mcp("auth", "broken"); check("a local one takes no login", said.code === 1 && said.said.includes("does not take a sign-in"), said)

  settings({ docs, broken, wiki: { type: "remote", url: other.url } })
  said = await until("the new settings", async () => { const all = await mcp("list"); return all.said.includes("! wiki") && all }); check("a new one is there without a restart", true)
  said = await mcp("auth"); check("with two that wait, one has to say which", said.code === 1 && said.said.includes("docs, wiki"), said)
  const child = start(["auth", "docs"]), url = await opened(); child.kill("SIGINT"); said = await end(child)
  check("Ctrl+C gives up", said.code === 1 && said.said.includes("given up") && await fetch(back(url, "good")).then(() => false, () => true), said)

  // Somebody at a terminal, whose browser is on another computer.
  let seen = ""
  const typed = Bun.spawn([program, "mcp", "auth", "docs"], { cwd: project, env, terminal: { cols: 200, rows: 40, data: (_: unknown, data: Uint8Array) => { seen += new TextDecoder().decode(data) } } } as never) as any
  const far = await opened(); await until("the question", () => seen.includes("paste the address"))
  typed.terminal.write(`${back(far, "good")}\r`)
  const code = await Promise.race([typed.exited, Bun.sleep(15000)]); if (code === undefined) typed.kill(9)
  check("the address can be pasted", code === 0 && seen.includes("docs is connected"), [code, seen])
} finally {
  server?.kill(); await server?.exited; remote.stop(); other.stop(); fs.rmSync(home, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all fine")
process.exit(failed ? 1 : 0)
