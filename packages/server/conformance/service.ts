// What clients on the same computer rely on: `thinkite serve` and `thinkite stop`, `thinkite run` beside a server, and `thinkite upgrade`.
//   bun conformance/service.ts target/debug/thinkite
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./lib/model"

const program = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "service-"))), project = `${home}/project`, model = new Model()
const entry = `${home}/state/thinkite/service.json`, database = `${home}/data/thinkite/thinkite.db`
fs.mkdirSync(project); fs.mkdirSync(`${home}/config/thinkite`, { recursive: true })
fs.writeFileSync(`${home}/config/thinkite/thinkite.json`, JSON.stringify({
  model: "fake/fake",
  providers: { fake: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: model.url, apiKey: "x" }, models: { fake: { capabilities: { tools: true }, limit: { context: 100000, output: 8000 } } } } },
}))
const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`]))
const env = { PATH: process.env.PATH!, HOME: home, SHELL: "/bin/sh", TMPDIR: os.tmpdir(), ...dirs, THINKITE_DISABLE_MODELS_FETCH: "1" }

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 900)) }
const spawn = (args: string[], more: object = {}, by = program) => Bun.spawn([by, ...args], { cwd: project, env: { ...env, ...more }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
async function call(args: string[], more: object = {}, by = program) {
  const child = spawn(args, more, by), late = setTimeout(() => child.kill(9), 20000)
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(late)
  return { code, said: out + err }
}
async function until(what: string, is: () => unknown) {
  for (const end = Date.now() + 20000; Date.now() < end; await Bun.sleep(20)) if (await is()) return
  throw new Error(`waited in vain for ${what}`)
}
const known = () => JSON.parse(fs.readFileSync(entry, "utf8")) as { pid: number; url: string; password: string; version: string }
/** The way a client does it: with nothing but the entry. */
const ask = async (method: string, url: string, body?: object) => {
  const { url: base, password } = known()
  const response = await fetch(base + url, { method, headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })
  return response.status === 204 ? undefined : (await response.json() as any)
}
/** Requests that belong to the work itself, and not to the title of a session. */
const worked = () => model.asked.filter((one) => one.body.tools?.length)
async function serve() {
  const child = spawn(["serve", "--port", "0"])
  await until("the server", () => { if (child.exitCode !== null) throw new Error("the server ended"); return fs.existsSync(entry) && known().pid === child.pid })
  await until("an answer", () => ask("GET", "/api/info").then((info) => info.pid === child.pid, () => false))
  return child
}

try {
  let server = await serve()
  check("only the user may read the entry", (fs.statSync(entry).mode & 0o777) === 0o600)
  check("the entry names the version", (await ask("GET", "/api/info")).version === known().version && known().version)
  const second = await call(["serve", "--port", "0"])
  check("a second server for the same database is refused", second.code === 1 && second.said.includes("already works with") && known().pid === server.pid, second)
  const other = spawn(["serve", "--port", "0"], { THINKITE_DB: `${home}/other/a.db`, XDG_STATE_HOME: `${home}/other/state` })
  await until("a server for another database", () => fs.existsSync(`${home}/other/state/thinkite/service.json`)); check("one for another database is not", other.exitCode === null)
  other.kill(); await other.exited

  const stopped = await call(["stop"])
  check("stop ends the server and takes the entry away", stopped.code === 0 && stopped.said.includes("has stopped") && !fs.existsSync(entry) && (await server.exited) === 0, stopped)
  check("stop without a server", (await call(["stop"])).said.includes("is not running"))

  server = await serve()
  const { id } = (await ask("POST", "/api/session", {})).data
  await ask("POST", `/api/session/${id}/prompt`, { text: "DO hang" })
  await until("the model to be asked", () => worked().length === 1)
  const refused = await call(["run", "-s", id, "more"])
  check("run stays away from a session the server works on", refused.code === 1 && refused.said.includes("is working on"), refused)
  const beside = await call(["run", "hello"])
  check("run works beside a server", beside.code === 0 && beside.said.includes("You said: hello"), beside)

  server.kill(9); await server.exited
  const before = worked().length
  const run = spawn(["run", "DO hang"]); await until("the run to ask", () => worked().length === before + 1)
  server = await serve(); await Bun.sleep(700)
  check("a server that starts beside a run leaves its work alone", worked().length === before + 1 && run.exitCode === null, worked().length - before)
  run.kill(); await run.exited; server.kill(); await server.exited
  const asked = worked().length
  server = await serve(); await until("the work to go on", () => worked().length > asked); await Bun.sleep(700)
  check("what a crash cut off goes on at the next start, once", worked().slice(asked).map((one) => one.session).join() === id, worked().slice(asked).map((one) => one.session))
  await call(["stop"]); await server.exited

  // The number may belong to any other program by now.
  const stranger = Bun.spawn(["sleep", "60"])
  fs.writeFileSync(entry, JSON.stringify({ pid: stranger.pid, url: "http://127.0.0.1:9", password: "x" }))
  check("stop does not end another program", (await call(["stop"])).said.includes("is not running") && stranger.exitCode === null)
  stranger.kill()

  {
    // The new one says so, and is this one otherwise.
    const bin = `${home}/bin`, out = `${home}/release`, log = `${home}/asked.log`
    for (const folder of [bin, out, `${home}/pack`]) fs.mkdirSync(folder)
    fs.copyFileSync(program, `${bin}/thinkite`); fs.symlinkSync(`${bin}/thinkite`, `${home}/link`)
    fs.writeFileSync(`${home}/pack/thinkite`, `#!/bin/sh\necho "$1" >> ${log}\n[ "$1" = --version ] && echo thinkite 99.0.0 && exit\nexec ${program} "$@"\n`, { mode: 0o755 })
    const file = `thinkite-${process.platform}-${process.arch}.tar.gz`
    Bun.spawnSync(["tar", "-czf", `${out}/${file}`, "-C", `${home}/pack`, "."])
    const sum = (text: string) => fs.writeFileSync(`${out}/${file}.sha256`, `${text}  ${file}\n`)
    let tag = "v0.0.1"
    // Its own script, which installs a file that this one knows nothing of.
    const script = fs.readFileSync(`${import.meta.dir}/../install.sh`, "utf8") + `\ntouch "$THINKITE_INSTALL_DIR/added"\n`
    const releases = Bun.serve({ port: 0, routes: { "/install.sh": () => new Response(script) }, fetch: ({ url }) => Response.json([{ tag_name: tag, assets: [{ name: "install.sh", browser_download_url: `${url}install.sh` }] }]) })
    const size = () => fs.statSync(`${bin}/thinkite`).size, old = size()
    const upgrade = () => call(["upgrade"], { THINKITE_RELEASES: releases.url.href, THINKITE_DOWNLOAD: `file://${out}` }, `${home}/link`)
    let told = await upgrade()
    check("upgrade does not go back to an older release", told.code === 0 && told.said.includes("is the newest one") && size() === old, told)
    tag = "v99.0.0"; sum("0"); told = await upgrade()
    check("a download that is not whole is not installed", told.code === 1 && told.said.includes("checksum") && size() === old, told)
    sum(new Bun.CryptoHasher("sha256").update(fs.readFileSync(`${out}/${file}`)).digest("hex"))
    server = await serve(); told = await upgrade()
    check("upgrade replaces the program and lets the new one take over the server", told.code === 0 && told.said.includes("goes on with it") && size() < 1000 && fs.existsSync(`${bin}/added`) && fs.readFileSync(log, "utf8") === "--version\n--version\nstart\n", told)
    await call(["stop"]); await server.exited; releases.stop()
  }

  const foreign = `${home}/opencode.db`; { const db = new Database(foreign); db.run("CREATE TABLE migration (id TEXT)"); db.close() }
  const bytes = fs.readFileSync(foreign), theirs = await call(["serve", "--port", "0"], { THINKITE_DB: foreign })
  check("a database of opencode is refused and not touched", theirs.code === 1 && theirs.said.includes("database of opencode") && bytes.equals(fs.readFileSync(foreign)), theirs)
  { const db = new Database(database); db.run("PRAGMA user_version = 9"); db.close() }
  const newer = await call(["serve", "--port", "0"])
  check("so is one of another version", newer.code === 1 && newer.said.includes("version 9"), newer)
} catch (error) {
  check("the test itself", false, String(error))
} finally {
  if (fs.existsSync(entry)) await call(["stop"])
  model.stop(); fs.rmSync(home, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
