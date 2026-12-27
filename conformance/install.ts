// install.sh with a download from this computer, in folders of its own.
//   bun conformance/install.ts [thinkite]
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const own = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`), script = path.resolve(import.meta.dir, "../install.sh")
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "install-"))), bin = `${home}/.local/bin`, target = `${bin}/thinkite`
const name = `thinkite-${process.platform}-${process.arch}.tar.gz`
let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more).slice(0, 900)) }
const pack = (file: string) => { fs.rmSync(`${home}/pack`, { recursive: true, force: true }); fs.mkdirSync(`${home}/pack`, { recursive: true }); fs.copyFileSync(file, `${home}/pack/thinkite`); fs.chmodSync(`${home}/pack/thinkite`, 0o755); Bun.spawnSync(["tar", "-czf", `${home}/${name}`, "-C", `${home}/pack`, "."]); return fs.readFileSync(`${home}/${name}`) }
const files: Record<string, Uint8Array | string> = {}
const offer = (data: Buffer) => { files[name] = data; files[`${name}.sha256`] = `${crypto.createHash("sha256").update(data).digest("hex")}  ${name}\n` }
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { const file = files[new URL(request.url).pathname.slice(1)]; return file ? new Response(file) : new Response("", { status: 404 }) } })
async function install(env: object = {}) {
  const child = Bun.spawn(["sh", script], { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: home, THINKITE_DOWNLOAD: `http://127.0.0.1:${server.port}`, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, said: out + err, left: fs.readdirSync(home).filter((file) => file.startsWith("tmp.")) }
}
const PATH = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`

let result = await install(); check("says that there is no release", result.code === 1 && result.said.includes("cannot download") && !fs.existsSync(target), result)
offer(pack(own)); files[`${name}.sha256`] = `${"0".repeat(64)}  ${name}\n`
result = await install(); check("refuses a wrong checksum", result.code === 1 && result.said.includes("checksum") && !fs.existsSync(target), result)
fs.writeFileSync(`${home}/broken`, "#!/bin/sh\nexit 1\n"); offer(pack(`${home}/broken`))
result = await install(); check("refuses a program that does not run", result.code === 1 && result.said.includes("does not run") && !fs.existsSync(target), result)
offer(pack(own))
result = await install(); check("installs", result.code === 0 && fs.statSync(target).size === fs.statSync(own).size && Bun.spawnSync([target, "--version"]).exitCode === 0, result)
check("says that the PATH is missing", result.said.includes(`export PATH="${bin}:$PATH"`), result)
check("says how to go on", result.said.includes("experiment") && result.said.includes("thinkite run") && result.said.includes("thinkite serve"))
const running = Bun.spawn([target, "serve", "--port", "0"], { cwd: home, env: { HOME: home, PATH, THINKITE_DISABLE_MODELS_FETCH: "1" }, stdout: "pipe", stderr: "ignore" }); await running.stdout.getReader().read()
result = await install({ PATH }); check("replaces it while it runs", result.code === 0 && running.exitCode === null && Bun.spawnSync([target, "--version"]).exitCode === 0 && !result.said.includes("export PATH"), result)
running.kill(); await running.exited
result = await install({ THINKITE_INSTALL_DIR: `${home}/a b`, PATH }); check("into another folder, and names the one that is found first", result.code === 0 && fs.existsSync(`${home}/a b/thinkite`) && result.said.includes(`first: ${target}`), result)
check("leaves nothing behind", !result.left.length && fs.readdirSync(bin).join() === "thinkite", [result.left, fs.readdirSync(bin)])
const half = fs.readFileSync(script, "utf8").split("\n").slice(0, 60).join("\n"); fs.rmSync(target); Bun.spawnSync(["sh", "-c", half], { env: { HOME: home, PATH, THINKITE_DOWNLOAD: `http://127.0.0.1:${server.port}` } }); check("half a script does nothing", !fs.existsSync(target))

server.stop(true); fs.rmSync(home, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
