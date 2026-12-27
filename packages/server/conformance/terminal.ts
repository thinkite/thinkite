// Terminals beside a session, as a client over HTTP and WebSocket sees them.
//   bun conformance/terminal.ts target/debug/thinkite
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const program = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "terminal-"))), project = `${home}/project`
fs.mkdirSync(`${project}/sub`, { recursive: true })
const dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`]))
const env = { PATH: process.env.PATH!, HOME: home, SHELL: "/bin/bash", TMPDIR: os.tmpdir(), ...dirs, THINKITE_DISABLE_MODELS_FETCH: "1", THINKITE_SERVER_PASSWORD: "secret" }
const headers = { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" }
const PTY = "/api/experimental/persistent-pty", LEFT = "\x1b[?1049l"

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 900)) }
async function until(what: string, is: () => unknown) {
  for (const end = Date.now() + 15000; Date.now() < end; await Bun.sleep(10)) if (await is()) return true
  check(`in time: ${what}`, false)
  return false
}
const server = Bun.spawn([program, "serve", "--port", "0"], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" })
const { value } = await server.stdout.getReader().read()
const base = new TextDecoder().decode(value).match(/http:\S+/)![0]
async function call(method: string, url: string, body?: unknown, more: object = headers) {
  const answer = await fetch(base + url, { method, headers: more as never, body: body === undefined ? undefined : JSON.stringify(body) }), text = await answer.text()
  return { status: answer.status, body: text ? JSON.parse(text) : undefined }
}
const session = async () => (await call("POST", "/api/session", { location: { directory: project } })).body.data.id as string
const list = async (id: string) => (await call("GET", `/api/experimental/session/${id}/terminal`)).body.data as any[]
const make = async (id: string, body: object = {}) => (await call("POST", `/api/experimental/session/${id}/terminal`, body))
const LOOP = `stty -echo; echo ready; while read -r line; do case "$line" in size) stty size;; bye) exit 7;; many) seq 1 60;; *) echo "got $line";; esac; done`
const loop = async (id: string) => (await make(id, { command: "/bin/sh", args: ["-c", LOOP] })).body.data
const lives = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

function watch(id: string, query = "", more: object = headers) {
  const ws = new WebSocket(`${base.replace("http", "ws")}${PTY}/${id}/connect${query}`, { headers: more } as never), told: any[] = []
  ws.binaryType = "arraybuffer"
  let output = "", closed: number | undefined
  const decoder = new TextDecoder()
  ws.onmessage = ({ data }) => { if (typeof data === "string") told.push(JSON.parse(data)); else output += decoder.decode(data as ArrayBuffer, { stream: true }) }
  ws.onclose = ({ code }) => (closed = code)
  return {
    told, get output() { return output }, get closed() { return closed }, get state() { return told.findLast((one) => one.type === "state") },
    type: (text: string) => ws.send(new TextEncoder().encode(text)), size: (cols: number, rows: number) => ws.send(JSON.stringify({ cols, rows })),
    shows: (text: string | RegExp) => until(`shows ${text}`, () => (typeof text === "string" ? output.includes(text) : text.test(output))),
    ready: () => until("the first picture", () => output || closed), end: () => { ws.close(); return until("the end", () => closed) },
  }
}

try {
  const id = await session()
  {
    check("none at first", !(await list(id)).length)
    const made = await loop(id), one = watch(made.id); await one.shows("ready")
    check("the first thing is the state", one.told[0].type === "state" && one.told[0].controls && one.told[0].size.cols === 80 && one.told[0].size.rows === 24, one.told)
    check("the picture starts afresh", one.output.startsWith("\x1bc"), one.output)
    one.type("hello\n"); await one.shows("got hello"); one.type("many\n"); await one.shows("\n60\r\n"); await one.end()
    const again = watch(made.id); await again.ready()
    check("coming back shows everything, also what is above the screen", /ready[^]*got hello[^]*\n1\D[^]*60/.test(again.output), again.output)
    again.size(100, 30); await until("the new size", () => again.state.size.cols === 100); again.type("size\n"); await again.shows("30 100")
    check("the list has it", (await list(id)).map((one) => one.id).join() === made.id && !(await list(await session())).length)
    again.type("bye\n"); await until("the end", () => again.closed)
    check("its program ends", again.told.at(-1).type === "exited" && again.told.at(-1).exitCode === 7 && again.closed === 1000 && !(await list(id)).length, again.told)
  }
  {
    const made = await loop(id), first = watch(made.id); await first.shows("ready")
    const second = watch(made.id); await second.ready(); await until("who controls", () => !first.state.controls)
    check("whoever comes last controls", second.state.controls)
    first.type("no\n"); first.size(50, 10); second.size(90, 20); second.type("size\n"); await second.shows("20 90"); await first.shows("20 90")
    check("others only look, and hear of the size", !first.output.includes("got no") && first.state.size.cols === 90, first.told)
    await second.end(); await until("control comes back", () => first.state.controls); first.type("mine\n"); await first.shows("got mine")
    first.size(0, 5); first.size(60000, 60000); await until("a sane size", () => first.state.size.cols === 1000 && first.state.size.rows === 1000); await first.end()
    check("closing it", (await call("DELETE", `${PTY}/${made.id}`)).status === 204 && !lives(made.pid) && (await call("DELETE", `${PTY}/${made.id}`)).status === 404)
  }
  {
    const made = (await make(id, { cwd: "sub" })).body.data, one = watch(made.id); await one.ready()
    check("the shell of the user, in a folder of the session", made.command === "/bin/bash" && made.args.join() === "-l" && made.cwd === `${project}/sub`, made)
    one.type("export PS1='> '; pwd -P; echo $TERM $((40+2))\n"); await one.shows(`${project}/sub`); await one.shows("xterm-256color 42")
    one.type("seq 100 140 > numbers; vi numbers\n"); await one.shows(/\[\?1049h[^]*110/)
    const late = watch(made.id); await late.ready()
    check("an editor is there for whoever comes later", late.output.includes("\x1b[?1049h") && late.output.includes("110"), late.output)
    late.type("\x1b:q!\r"); await until("a new picture", () => late.output.lastIndexOf("\x1bc") > 0)
    check("and what is behind it as well", late.output.slice(late.output.lastIndexOf("\x1bc")).includes("xterm-256color 42") && one.output.includes(LEFT), late.output.slice(-600))
    late.type("sleep 1000 & sleep 1001\n"); await Bun.sleep(300); await one.end(); await late.end()
    const ours = () => Bun.spawnSync(["ps", "-A", "-o", "pid=,command="]).stdout.toString().split("\n").filter((line) => / sleep 100[01]$/.test(line)).length
    check("two programs are running", ours() === 2, ours()); await call("DELETE", `${PTY}/${made.id}`); await until("nothing is left of it", () => ours() === 0)
  }
  {
    const ask = `stty raw -echo; printf '\\033[6n'; dd bs=1 count=6 2>/dev/null | od -c | head -1; stty sane; echo asked; sleep 1000`
    const made = (await make(id, { command: "/bin/sh", args: ["-c", ask] })).body.data; await Bun.sleep(500)
    const one = watch(made.id); await one.shows("asked")
    check("a program gets answers while nobody watches", /033\s+\[\s+1\s+;\s+1\s+R/.test(one.output), one.output); await one.end()
    const deaf = (await make(id, { command: "/bin/sh", args: ["-c", "trap '' HUP; echo deaf; while :; do sleep 0.1; done"] })).body.data, other = watch(deaf.id); await other.shows("deaf")
    await call("DELETE", `${PTY}/${deaf.id}`); check("a program that does not listen is killed", !lives(deaf.pid)); await until("told", () => other.closed)
  }
  {
    const made = (await make(id, { command: "/bin/sh", args: ["-c", "sleep 0.3; seq 1 300000; echo 'all of it'; sleep 1000"] })).body.data, one = watch(made.id)
    await one.shows("all of it"); check("a lot of output", one.output.includes("299999\r\n300000\r\n"))
    const last = (await make(id, { command: "/bin/sh", args: ["-c", "sleep 0.2; seq 1 5000; echo last"] })).body.data, two = watch(last.id); await until("its end", () => two.closed)
    check("the last output comes before the end", two.output.endsWith("last\r\n"), two.output.slice(-100))
  }
  {
    const made = await loop(id), url = `${PTY}/${made.id}/connect-token`, wants = { ...headers, "x-opencode-ticket": "1" }
    const ticket = async () => (await call("POST", url, undefined, wants)).body.data.ticket
    const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }
    const status = async (url: string, more: object) => (await fetch(base + url, { headers: more as never })).status
    const mine = await ticket(), one = watch(made.id, `?ticket=${mine}`, {}); await one.shows("ready"); one.type("in\n"); await one.shows("got in"); await one.end()
    check("a ticket works once", await status(`${PTY}/${made.id}/connect?ticket=${mine}`, upgrade) === 403)
    check("no ticket, a wrong one, another terminal", (await Promise.all([status(`${PTY}/${made.id}/connect`, upgrade), status(`${PTY}/${made.id}/connect?ticket=x`, upgrade), status(`${PTY}/pty_x/connect?ticket=${await ticket()}`, upgrade)])).join() === "401,403,403")
    check("a ticket opens nothing else", await status(`/api/experimental/session/${id}/terminal?ticket=${await ticket()}`, {}) === 401)
    check("not for another page", await status(`${PTY}/${made.id}/connect`, { ...headers, ...upgrade, origin: "http://evil.test" }) === 403 && (await fetch(base + url, { method: "POST", headers })).status === 403)
    const ours = (await make(id, { command: "/bin/sh", args: ["-c", "command -v thinkite; read -r line"] })).body.data, first = watch(ours.id)
    check("our own command is there", await first.shows("/thinkite")); first.type("\n"); await first.end()
    const none = watch("pty_nothing"); await until("no such terminal", () => none.closed); check("a terminal that is not there", none.closed === 4404 && !none.output)
    const wrong = await Promise.all([make(id, { cwd: "gone" }), make(id, { command: "/no/such/shell" }), make(id, { size: { cols: 0, rows: 5 } }), make("ses_nobody")])
    check("what cannot be opened", wrong.map((one) => one.status).join() === "400,400,400,404", wrong)
  }
  {
    const other = await session(), made = await loop(other), one = watch(made.id); await one.shows("ready"); await call("DELETE", `/api/session/${other}`)
    await until("gone with its session", () => one.closed); check("its shell too", !lives(made.pid))
    const put = await session(), shelved = await loop(put); await call("PATCH", `/api/session/${put}`, { archived: true })
    check("an archived session has none", !lives(shelved.pid) && !(await list(put)).length)
    const pids = (await list(id)).map((one) => one.pid), open = watch((await list(id))[0].id); await open.ready(); server.kill("SIGTERM"); await server.exited
    check("a server that stops leaves nothing behind", pids.length && !pids.some(lives), pids)
  }
} finally {
  server.kill(9)
  fs.rmSync(home, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all fine")
process.exit(failed ? 1 : 0)
