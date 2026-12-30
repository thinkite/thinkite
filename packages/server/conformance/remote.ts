// Remote control: another device reaches the server over iroh, with the library that the phone uses. All on this computer.
//   bun add --no-save @number0/iroh   (or name a file next to an installed one)
//   bun conformance/remote.ts target/debug/thinkite [~/thinkite/package.json]
import { generateKeyPairSync, randomBytes, sign, verify, createPublicKey } from "node:crypto"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Model } from "./lib/model"

const program = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
const { Endpoint, EndpointAddr, EndpointId } = createRequire(path.resolve(process.argv[3] ?? import.meta.path))("@number0/iroh")
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-"))), project = `${home}/project`
fs.mkdirSync(project); fs.mkdirSync(`${home}/Desktop`); fs.mkdirSync(`${home}/data/thinkite`, { recursive: true })
const file = `${home}/data/thinkite/remote.json`, model = new Model(); let beside: any
fs.mkdirSync(`${home}/config/thinkite`, { recursive: true })
fs.writeFileSync(`${home}/config/thinkite/thinkite.json`, JSON.stringify({
  model: "fake/fake", permissions: [{ action: "*", resource: "*", effect: "allow" }],
  providers: { fake: { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: model.url, apiKey: "x" }, models: { fake: { capabilities: { tools: true }, limit: { context: 100000, output: 8000 } } } } },
}))

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 900)) }
async function until<T>(what: string, is: () => T | Promise<T>, limit = 10000) {
  for (const end = Date.now() + limit; Date.now() < end; await Bun.sleep(20)) { const got = await is(); if (got) return got }
  throw new Error(`waited in vain for ${what}`)
}
const late = <T>(what: string, work: Promise<T>, limit = 10000) => Promise.race([work, Bun.sleep(limit).then(() => { throw new Error(`${what} took too long`) })]) as Promise<T>
const bytes = (text: string | Uint8Array) => Array.from(Buffer.from(text as string)), text = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

// The account service.
const service = generateKeyPairSync("ed25519"), publicOf = (key: any) => key.export({ format: "jwk" }).x as string
const now = () => Math.floor(Date.now() / 1000)
function credential(claims: object, key = service.privateKey) {
  const signed = `${text({ alg: "EdDSA", typ: "thinkite-connect+jwt" })}.${text({ sub: "ada", host, iat: now(), exp: now() + 600, ...claims })}`
  return `${signed}.${sign(null, Buffer.from(signed), key).toString("base64url")}`
}

// What else the server asks of it: who is in the account, and to forget this computer.
const account = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (asked) => Response.json(asked.url.endsWith("/credentials") ? { credential: credential(await asked.json() as object) } : { devices: [{ id: host, name: "first", platform: "Linux", createdAt: "", current: false }] }) })

// The server.
let url = "", host = "", port = 0, said = "", child: any
const env = {
  PATH: process.env.PATH!, HOME: home, SHELL: "/bin/sh", TMPDIR: os.tmpdir(), THINKITE_DISABLE_MODELS_FETCH: "1", THINKITE_SERVER_PASSWORD: "secret",
  THINKITE_ACCOUNT_KEYS: publicOf(service.publicKey), THINKITE_ACCOUNT_URL: account.url.origin, THINKITE_REMOTE_LOCAL: "1", THINKITE_LOG: "warn,thinkite=info",
  ...Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`])),
}
async function serve() {
  said = ""
  child = Bun.spawn([program, "serve", "--port", "0"], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  for (const pipe of [child.stdout, child.stderr]) void (async () => { for await (const part of pipe) said += Buffer.from(part) })()
  url = (await until("the server", () => said.match(/listening on (\S+)/)))[1]!
}
/** Where devices connect. A line in the log says it. */
const door = async () => { port = Number((await until("the door", () => [...said.replace(/\x1b\[\d*m/g, "").matchAll(/other devices can connect sockets=\[0\.0\.0\.0:(\d+)/g)].at(-1)))[1]) }
async function ask(method: string, where: string, body?: object) {
  const response = await fetch(url + where, { method, headers: { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" }, body: body && JSON.stringify(body) })
  return response.status === 204 ? undefined : (await response.json() as any)
}
const remote = "/api/experimental/remote"
/** The computer goes into the account. */
const turnOn = (userID: string) => ask("PUT", remote, { userID, email: `${userID}@example.com` })

// A device.
const open: any[] = []
async function device() {
  const builder = Endpoint.builder(); builder.applyMinimal(); builder.secretKey(Array.from(randomBytes(32)))
  const endpoint = await builder.bind(), key = Buffer.from(endpoint.id().toBytes()).toString("base64url")
  open.push(endpoint)
  const connect = (alpn: string) => late("connecting", endpoint.connect(new EndpointAddr(EndpointId.fromBytes(Array.from(Buffer.from(host, "base64url"))), null, [`127.0.0.1:${port}`]), bytes(alpn))) as Promise<any>
  async function talk(first: object = { type: "hello", protocolVersion: "0.5.0", credential: credential({ client: key }) }) {
    const connection = await connect("thinkite/rpc/1"), stream = await connection.openBi(), heard: any[] = []
    const send = (message: object | string) => { const body = Buffer.from(typeof message === "string" ? message : JSON.stringify(message)), size = Buffer.alloc(4); size.writeUInt32BE(body.length); return stream.send.writeAll([...size, ...body]) }
    void (async () => { for (;;) { const size = Buffer.from(await stream.recv.readExact(4)).readUInt32BE(); heard.push(JSON.parse(Buffer.from(await stream.recv.readExact(size)).toString())) } })().catch(() => {})
    await send(first)
    const hear = (type: string) => until(type, () => { const at = heard.findIndex((one) => one.type === type); return at >= 0 && heard.splice(at, 1)[0] })
    const call = async (type: string, more: object = {}) => {
      const requestId = crypto.randomUUID(); await send({ type, requestId, ...more })
      return until(type, () => heard.find((one) => one.requestId === requestId))
    }
    return { connection, send, hear, call, heard }
  }
  async function get(connection: any, where: string, stop?: string, head = "") {
    const stream = await connection.openBi(); let out = ""
    await stream.send.writeAll(bytes(`GET ${where} HTTP/1.1\r\nHost: daemon.iroh\r\n${head}\r\n`)); await stream.send.finish()
    for (;;) {
      const part = await stream.recv.read(65536).catch(() => null)
      if (!part?.length) return out
      out += Buffer.from(part)
      if (stop && out.includes(stop)) { await stream.recv.stop(0n).catch(() => {}); return out }
    }
  }
  return { key, connect, talk, get }
}
/** Why the other side ended the connection. */
const reason = async (connection: any, limit = 10000) => String(await late("closing", connection.closed(), limit))

const page = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello from a page") })
try {
  await serve()
  const off = await ask("GET", remote)
  host = off.publicKey
  check("off at first", off.listening === false && Buffer.from(host, "base64url").length === 32, off)
  check("only the user may read the key", (fs.statSync(file).mode & 0o777) === 0o600)
  const proof = await ask("POST", `${remote}/proof`)
  const message = `thinkite-computer-pairing-v1\n${host}\n${proof.issuedAt}`, key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: host }, format: "jwk" })
  check("signs for the account service", verify(null, Buffer.from(message), key, Buffer.from(proof.signature, "base64url")) && Math.abs(proof.issuedAt - now()) < 5, proof)
  const on = await turnOn("ada"); await door()
  check("can be reached once it is in an account", on.listening && on.accountID === "ada" && on.publicKey === host, on)

  const phone = await device(), other = await device()
  const main = await phone.talk()
  check("a device with a credential comes in", (await main.hear("server_info")).protocolVersion === "0.5.1")
  await main.send({ type: "ping", t: 7 }); const pong = await main.hear("pong")
  check("ping", pong.echoT === 7 && Math.abs(pong.t - Date.now()) < 5000, pong)

  // Who may not.
  const stranger = generateKeyPairSync("ed25519").privateKey, client = other.key
  const wrong: Record<string, object> = {
    no_credential: {}, malformed: { credential: "abc" }, bad_signature: { credential: credential({ client }, stranger) }, wrong_host: { credential: credential({ client, host: client }) },
    wrong_client: { credential: credential({ client: phone.key }) }, wrong_owner: { credential: credential({ client, sub: "bob" }) },
    not_yet_valid: { credential: credential({ client, iat: now() + 300 }) }, expired: { credential: credential({ client, exp: now() - 300 }) },
  }
  for (const [why, more] of Object.entries(wrong)) {
    const one = await other.talk({ type: "hello", protocolVersion: "0.5.0", ...more }), error = await one.hear("error")
    check(`refused: ${why}`, error.code === "unauthenticated" && error.reason === why && (await reason(one.connection)).includes(why), error)
  }
  const old = await other.talk({ type: "hello", protocolVersion: "0.4.0" }), outdated = await old.hear("error")
  check("an old device is told to update first", outdated.code === "incompatible_protocol" && outdated.protocolVersion === "0.5.1", outdated)
  const early = await other.talk({ type: "getForwardPorts", requestId: "a" }), rude = await early.hear("error")
  check("nothing works before hello", rude.code === "incompatible_protocol" && !rude.protocolVersion && rude.message.startsWith("hello required"), rude)

  // HTTP.
  const web = await phone.connect("thinkite/http/1"), info = await phone.get(web, "/api/info", "}}")
  check("requests need no password", info.startsWith("HTTP/1.1 200") && info.includes(`"pid":${child.pid}`), info)
  check("a wrong one does not matter", (await phone.get(web, "/api/info", "}}", "Authorization: Basic eDp5\r\n")).startsWith("HTTP/1.1 200"))
  check("events", (await phone.get(web, "/api/event", "server.connected")).includes("text/event-stream"))
  check("without a device they still do", (await fetch(`${url}/api/info`)).status === 401)
  const many = await Promise.all(Array.from({ length: 40 }, () => phone.get(web, "/api/session/active", "}")))
  check("many at once", many.every((one) => one.startsWith("HTTP/1.1 200")))
  const ahead = other.connect("thinkite/http/1").then(async (connection) => ({ connection, info: await other.get(connection, "/api/info", "}}") }))
  await Bun.sleep(300)
  const second = await other.talk(); await second.hear("server_info")
  check("a request that is ahead of the hello waits for it", (await ahead).info.startsWith("HTTP/1.1 200"))
  const nobody = await device(), start = Date.now(), closed = await reason(await nobody.connect("thinkite/tcp/1"))
  check("a device that never says hello is turned away", closed.includes("no_credential") && Date.now() - start > 4000, closed)

  // Ports.
  async function through(to: number) {
    const tunnel = await phone.connect("thinkite/tcp/1"), stream = await tunnel.openBi(); let out = ""
    await stream.send.writeAll([to >> 8, to & 255, ...bytes("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")])
    for (;;) { const part = await late("the page", stream.recv.read(65536) as Promise<any>).catch(() => null); if (!part?.length) return out; out += Buffer.from(part) }
  }
  check("a page on a port", (await through(page.port!)).includes("hello from a page"))
  check("a port where nothing listens", (await through(1)) === "")

  // Folders.
  const roots = await main.call("getFilesystemRoots")
  check("where to start", roots.type === "getFilesystemRoots.response" && roots.home === home && roots.desktop === `${home}/Desktop` && !("documents" in roots) && roots.recentCwds.length === 0, roots)
  const gone = `${home}/gone`; fs.mkdirSync(gone)
  for (const directory of [project, gone, `${home}/Desktop`]) { await ask("POST", "/api/session", { location: { directory } }); await Bun.sleep(5) }
  fs.rmdirSync(gone)
  const recent = (await main.call("getFilesystemRoots")).recentCwds
  check("the last folders", recent.map((one: any) => one.path).join() === [`${home}/Desktop`, project].join() && !Number.isNaN(Date.parse(recent[0].lastUsedAt)), recent)
  fs.mkdirSync(`${project}/b`); fs.mkdirSync(`${project}/A`); fs.mkdirSync(`${project}/.hidden`); fs.writeFileSync(`${project}/a.txt`, "")
  const names = async (more: object) => (await main.call("listDirectory", { path: "~/project", ...more })).entries.map((one: any) => `${one.name}:${one.kind}`).join()
  check("a folder", (await names({})) === "A:directory,b:directory" && (await names({ includeFiles: true, includeHidden: true })) === ".hidden:directory,A:directory,b:directory,a.txt:file", await names({}))
  const listed = await main.call("listDirectory", { path: "~/project/../project/" }), root = await main.call("listDirectory", { path: "/" })
  check("its place", listed.path === project && listed.parent === home && listed.entries[0].path === `${project}/A` && root.parent === null && root.path === "/", listed)
  check("no such folder", (await main.call("listDirectory", { path: "/nowhere" })).code === "not_found" && (await main.call("listDirectory", { path: `${project}/a.txt` })).code === "not_a_directory")
  fs.symlinkSync(`${project}/b`, `${project}/link`); check("a link to a folder is one", (await names({})) === "A:directory,b:directory,link:directory", await names({}))
  const seen = await ask("GET", "/api/experimental/folder?path=~/project/"), made = await ask("POST", "/api/experimental/folder", { path: "project/new/one" })
  check("choosing a folder", seen.home === home && seen.folders.join() === ".hidden,A,b,link" && made.path === `${project}/new/one` && fs.statSync(made.path).isDirectory(), [seen, made])
  check("what is not a folder", (await ask("GET", "/api/experimental/folder?path=/nowhere")).message === "There is no such folder." && (await ask("POST", "/api/experimental/folder", { path: `${project}/a.txt` })).message === "This is not a folder.")
  check("something newer than the server", (await main.call("dance")).code === "unsupported")
  await main.send("{"); await main.send({ type: "ping", t: 8 }); check("nonsense is ignored", (await main.hear("pong")).echoT === 8)

  // Another computer uses this one.
  const second_home = `${home}/second`, dirs = Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${second_home}/${name.toLowerCase()}`]))
  fs.mkdirSync(second_home); let heard = ""
  beside = Bun.spawn([program, "serve", "--port", "0"], { cwd: second_home, env: { ...env, ...dirs, HOME: second_home, THINKITE_REMOTE_LOCAL: `127.0.0.1:${port}` }, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  void (async () => { for await (const part of beside.stdout) heard += Buffer.from(part) })()
  const base = (await until("the second server", () => heard.match(/listening on (\S+)/)))[1]!, first = `/api/experimental/computer/${host}`, login = `auth_token=${btoa("opencode:secret")}`
  const go = async (method: string, where: string, body?: object) => { const response = await fetch(`${base}${where}`, { method, headers: { authorization: `Basic ${btoa("opencode:secret")}`, origin: "http://localhost:1", "x-opencode-ticket": "1", "content-type": "application/json" }, body: body && JSON.stringify(body) }); return { status: response.status, told: await response.json() as any } }
  check("not without an account", (await go("GET", `${first}/api/info`)).told.kind === "signed_out")
  await go("PUT", remote, { userID: "ada", email: "ada@example.com" })
  const hers = await Promise.all(Array.from({ length: 20 }, () => go("GET", `${first}/api/info`)))
  check("the other computer answers", hers.every((one) => one.status === 200 && one.told.pid === child.pid), hers[0])
  check("which is a computer", (await go("GET", `${remote}/device`)).told[0].isComputer === true)
  const there = await go("POST", `${first}/api/session`, { location: { directory: project } })
  check("it works there", there.told.data?.location.directory === project && (await go("GET", `${first}/api/experimental/folder?path=~`)).told.home === home, there)
  check("a wrong request is told", (await go("GET", `${first}/api/session/ses_none`)).status === 404)
  const stream = await fetch(`${base}${first}/api/event?${login}`), flow = stream.body!.getReader(); let news = ""
  void (async () => { for (;;) { const { value, done } = await flow.read(); if (done) return; news += Buffer.from(value!) } })().catch(() => {})
  await until("its events", () => news.includes("server.connected")); await ask("PATCH", `/api/session/${there.told.data.id}`, { title: "changed there" })
  check("its events arrive", await until("the change", () => news.includes("changed there"))); await flow.cancel()
  const pty = `${first}/api/experimental/persistent-pty`, terminal = (await go("POST", `${first}/api/experimental/session/${there.told.data.id}/terminal`, { command: "/bin/sh" })).told, token = (await go("POST", `${pty}/${terminal.data?.id}/connect-token`)).told
  const socket = new WebSocket(`${base.replace("http", "ws")}${pty}/${terminal.data?.id}/connect?ticket=${token.data?.ticket}&${login}`); let shown_there = ""; socket.binaryType = "arraybuffer"
  socket.onmessage = ({ data }) => { shown_there += typeof data === "string" ? data : Buffer.from(data) }
  await late("the terminal", new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })); socket.send(new TextEncoder().encode("echo $((40+2))\n"))
  check("a terminal there", await until("the shell", () => shown_there.includes("42")), shown_there); socket.close()
  const led = await go("POST", `${remote}/port/${host}/${page.port}`), again_led = await go("POST", `${remote}/port/${host}/${page.port}`)
  check("a page there", led.told.port !== page.port && again_led.told.port === led.told.port && (await (await fetch(`http://127.0.0.1:${led.told.port}/`)).text()) === "hello from a page", led)
  const free = await new Promise<number>((done) => { const one = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }), at = one.port!; void one.stop(true).then(() => done(at)) })
  check("the same port, if it is free", (await go("POST", `${remote}/port/${host}/${free}?same=true`)).told.port === free && (await go("POST", `${remote}/port/${host}/${new URL(base).port}?same=true`)).status !== 200)
  check("strangers stay out", (await fetch(`${base}${first}/api/info`)).status === 401 && (await go("GET", "/api/experimental/computer/abc/api/info")).told.kind === "unknown_computer")

  // Changes.
  Bun.spawnSync(["git", "init", "-q"], { cwd: project })
  check("follow a folder", (await main.call("subscribeGitStatus", { cwd: project })).cwd === project)
  await Bun.sleep(1200); main.heard.splice(0)
  fs.writeFileSync(`${project}/new.txt`, "x"); check("an edit is told", (await main.hear("gitStatus")).cwd === project)
  await Bun.sleep(1200); main.heard.splice(0)
  Bun.spawnSync(["git", "add", "."], { cwd: project }); await Bun.sleep(1200); check("the index is not", !main.heard.length, main.heard)
  const feed = await fetch(`${url}/api/experimental/vcs/event?location[directory]=${encodeURIComponent(project)}&auth_token=${btoa("opencode:secret")}`), reader = feed.body!.getReader(); let events = ""
  void (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; events += Buffer.from(value!) } })().catch(() => {})
  await until("the feed", () => events.includes("server.connected")); await Bun.sleep(700); fs.writeFileSync(`${project}/new.txt`, "y")
  check("the same as an event", (await until("the event", () => events.includes("vcs.changed"))) && (await main.hear("gitStatus")), events); await reader.cancel()
  await main.call("unsubscribeGitStatus", { cwd: project }); await Bun.sleep(1200); main.heard.splice(0)
  fs.writeFileSync(`${project}/new.txt`, "z"); await Bun.sleep(1200); check("until the device has enough", !main.heard.length, main.heard)
  // What the agent shows is there on the phone at once.
  await main.call("subscribeForwardPorts"); const { id } = (await ask("POST", "/api/session", { location: { directory: project } })).data
  await ask("POST", `/api/session/${id}/prompt`, { text: `DO server ${JSON.stringify({ name: "docs", port: page.port })}` })
  const told = (await main.hear("forwardPorts")).ports, shown = (await main.call("getForwardPorts")).ports
  check("the agent shows a page", JSON.stringify(told) === JSON.stringify([{ port: page.port, directory: project, name: "docs" }]) && JSON.stringify(shown) === JSON.stringify(told), { told, shown })
  await ask("DELETE", `/api/experimental/server/${(await ask("GET", "/api/experimental/server")).data[0].id}`); check("and takes it away", (await main.hear("forwardPorts")).ports.length === 0)
  check("the ports", (await main.call("subscribeForwardPorts")).type === "subscribeForwardPorts.response" && (await main.call("getForwardPorts")).ports.length === 0 && (await main.call("unsubscribeForwardPorts")).type === "unsubscribeForwardPorts.response")

  // How long a device may stay. The clocks may differ by two minutes.
  const short = await other.talk({ type: "hello", protocolVersion: "0.5.0", credential: credential({ client, exp: now() - 117 }) }); await short.hear("server_info")
  await short.send({ type: "renew_credential", credential: credential({ client, exp: now() - 115 }) }); await short.hear("credential_renewed")
  const tunnel = await other.connect("thinkite/http/1"), begun = Date.now(); await other.get(tunnel, "/api/info", "}}")
  check("one whose time is over has to leave", (await short.hear("error")).reason === "expired" && (await reason(short.connection)).includes("expired") && (await reason(tunnel)).includes("expired"))
  check("but not before", Date.now() - begun > 2500, Date.now() - begun)
  const third = await other.talk(); await third.hear("server_info"); const attached = await other.connect("thinkite/http/1"); await other.get(attached, "/api/info", "}}")
  await third.send({ type: "renew_credential", credential: "nonsense" })
  check("so does one with a bad new credential", (await third.hear("error")).reason === "malformed" && (await reason(attached)).includes("malformed"))
  check("the others stay", (await phone.get(web, "/api/info", "}}")).startsWith("HTTP/1.1 200"))

  // In and out.
  await turnOn("ada"); check("signed in twice changes nothing", (await phone.get(web, "/api/info", "}}")).startsWith("HTTP/1.1 200"))
  await turnOn("bob"); await reason(web); await door()
  const mine = await phone.talk(); check("another account takes over", (await mine.hear("error")).reason === "wrong_owner")
  await turnOn("ada"); await door(); const back = await phone.talk(); await back.hear("server_info")
  const stopping = Date.now(); child.kill(); await child.exited; check("the server stops at once", Date.now() - stopping < 3000, Date.now() - stopping); await reason(back.connection)
  await serve(); await door()
  const again = await ask("GET", remote); check("still on with the next server", again.listening && again.publicKey === host, again)
  const last = await phone.talk(); check("and the device comes in", (await last.hear("server_info")) !== undefined)
  const ended = await ask("DELETE", remote); await reason(last.connection)
  check("signed out means out", !ended.accountID && !ended.listening && !ended.isLeaving && !JSON.parse(fs.readFileSync(file, "utf8")).owner, ended)
  child.kill(); await child.exited; await serve()
  check("and stays off", (await ask("GET", remote)).listening === false && !said.includes("other devices can connect"), said)
} catch (error) {
  failed++; console.log("FAIL", error, said.slice(-1500))
} finally {
  child?.kill(); beside?.kill(); page.stop(true); account.stop(true); model.stop(); await child?.exited
  fs.rmSync(home, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all good")
process.exit(failed ? 1 : 0)
