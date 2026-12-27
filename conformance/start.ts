// `thinkite start`: one server for a user, and the newest of those there are.
//   bun conformance/start.ts target/debug/thinkite
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./lib/model"

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "start-"))), project = `${home}/project`, model = new Model()
const state = `${home}/state/thinkite`, entry = `${state}/service.json`, same = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
fs.mkdirSync(project); fs.mkdirSync(`${home}/config/thinkite`, { recursive: true })
fs.writeFileSync(`${home}/config/thinkite/thinkite.json`, JSON.stringify({
  model: "fake/fake",
  providers: { fake: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: model.url, apiKey: "x" }, models: { fake: { capabilities: { tools: true }, limit: { context: 100000, output: 8000 } } } } },
}))
const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`]))
const env = { PATH: process.env.PATH!, HOME: home, SHELL: "/bin/sh", TMPDIR: os.tmpdir(), ...dirs, THINKITE_DISABLE_MODELS_FETCH: "1" }

/** The same program with another version in it, which has to be as long. */
const now = Bun.spawnSync([same, "--version"]).stdout.toString().trim().split(" ")[1]!
function other(version: string) {
  const file = `${home}/${version}/thinkite`, bytes = fs.readFileSync(same)
  if (version.length !== now.length) throw new Error(`${version} and ${now} differ in length`)
  for (let at = bytes.indexOf(now); at >= 0; at = bytes.indexOf(now, at)) bytes.write(version, at)
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, bytes, { mode: 0o755 })
  if (process.platform === "darwin") Bun.spawnSync(["codesign", "-f", "-s", "-", file])
  return file
}
const older = other(now.replace(/\d/g, "0")), newer = other(now.replace(/^\d/, "9"))

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 900)) }
async function until(what: string, is: () => unknown) {
  for (const end = Date.now() + 15000; Date.now() < end; await Bun.sleep(20)) if (await is()) return
  throw new Error(`waited in vain for ${what}`)
}
async function call(program: string, args: string[], more: object = {}) {
  const child = Bun.spawn([program, ...args], { cwd: project, env: { ...env, ...more }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }), late = setTimeout(() => child.kill(9), 25000)
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(late); return { code, said: out + err }
}
const known = () => JSON.parse(fs.readFileSync(entry, "utf8")) as { pid: number; url: string; password: string; version: string }
const ask = async (method: string, url: string, body?: object) => {
  const { url: base, password } = known(), response = await fetch(base + url, { method, headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })
  return response.status === 204 ? undefined : (await response.json() as any)
}
const lives = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const start = async (program: string) => { const { code, said } = await call(program, ["start"]); if (code) check(`${program} starts`, false, said); return { code, said, ...known() } }

try {
  const all = await Promise.all(Array.from({ length: 6 }, () => start(older))), first = all[0]!
  check("six at once start one server", new Set(all.map((one) => one.pid)).size === 1 && all.every((one) => !one.code), all)
  check("it goes on alone, and nobody prints its password", lives(first.pid) && all.every((one) => !one.said), first.said)
  check("only the user may read its messages", (fs.statSync(`${state}/server.log`).mode & 0o777) === 0o600)

  const { id } = (await ask("POST", "/api/session", {})).data; await ask("POST", `/api/session/${id}/prompt`, { text: "DO hang" })
  const worked = () => model.asked.filter((one) => one.body.tools?.length); await until("the model to be asked", () => worked().length === 1)
  const next = await start(same)
  check("a newer program takes the place of an older server", next.pid !== first.pid && next.version === now && !lives(first.pid), next)
  await until("the work to go on", () => worked().length === 2); check("and goes on with its work", worked()[1]!.session === id)
  check("the same version leaves it alone", (await start(same)).pid === next.pid); check("so does an older one", (await start(older)).pid === next.pid)

  const top = await start(newer); await call(older, ["stop"])
  check("an older program starts the newest one there was", (await start(older)).version === top.version && known().pid !== top.pid, known())
  check("other commands take whichever runs", !(await call(older, ["mcp", "list"])).code && known().version === top.version)
  await call(older, ["stop"]); fs.rmSync(path.dirname(newer), { recursive: true }); check("or itself, if that one is gone", (await start(older)).version !== top.version)
  await call(older, ["stop"]); check("other commands start one", !(await call(same, ["mcp", "list"])).code && known().version === now)
  await call(same, ["stop"])

  fs.writeFileSync(`${home}/data/thinkite/broken.db`, "this is no database, but long enough to look like something else ".repeat(20))
  const broken = await call(same, ["start"], { THINKITE_DB: "broken.db" })
  check("one that cannot start says where to look", broken.code === 1 && broken.said.includes("server.log") && !fs.existsSync(entry), broken)
} catch (error) {
  check("the test itself", false, String(error))
} finally {
  if (fs.existsSync(entry)) await call(same, ["stop"])
  model.stop(); fs.rmSync(home, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all fine")
process.exit(failed ? 1 : 0)
