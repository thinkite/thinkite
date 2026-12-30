// Compares a server with the recorded behaviour. See README.md.
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { runScenario, type Scenario } from "./lib/scenario"

const { values: o } = parseArgs({
  options: {
    server: { type: "string" }, prefix: { type: "string", default: "OPENCODE" }, only: { type: "string" }, jobs: { type: "string", default: "5" },
    golden: { type: "string", default: path.join(import.meta.dir, "golden") }, record: { type: "boolean", default: false },
    keep: { type: "boolean", default: false }, lines: { type: "string", default: "40" },
  },
})
if (!o.server) throw new Error('give the command that starts the server, for example --server "bun /path/serve.ts --port {port} --resume"')
const scenarios: Scenario[] = []
for (const file of fs.readdirSync(path.join(import.meta.dir, "scenarios")).sort()) scenarios.push(...((await import(`./scenarios/${file}`)) as { default: Scenario[] }).default)
const only = o.only?.split(",")
const chosen = scenarios.filter((s) => !only || only.some((w) => s.name.includes(w)))
const out = path.join(import.meta.dir, "out")
for (const dir of [out, o.golden]) fs.mkdirSync(dir, { recursive: true })
const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-")
const started = Date.now()
let same = 0, failed = 0
const covered = new Set<string>(["GET /api/event"])

async function one(s: Scenario) {
  const began = Date.now()
  const report = (mark: string, detail = "") => console.log(`${mark} ${s.name} (${((Date.now() - began) / 1000).toFixed(1)} s)${detail ? "\n" + detail.replace(/^/gm, "    ") : ""}`)
  try {
    const found = await runScenario(s, { command: o.server!, prefix: o.prefix }, { keep: o.keep, used: covered })
    const golden = path.join(o.golden, `${slug(s.name)}.txt`), actual = path.join(out, `${slug(s.name)}.txt`)
    if (o.record) { fs.writeFileSync(golden, found); same++; return report("recorded") }
    if (!fs.existsSync(golden)) { failed++; return report("NO RECORDING") }
    fs.writeFileSync(actual, found)
    const diff = Bun.spawnSync(["diff", "-U3", golden, actual]).stdout.toString()
    if (!diff) { same++; return report("same     ") }
    failed++
    const lines = diff.split("\n").slice(2), limit = Number(o.lines)
    report("DIFFERENT", lines.slice(0, limit).join("\n") + (lines.length > limit ? `\n… ${lines.length - limit} more lines: diff -U3 ${golden} ${actual}` : ""))
  } catch (error) {
    failed++
    report("FAILED   ", error instanceof Error ? error.message : String(error))
  }
}
const queue = [...chosen]
await Promise.all(Array.from({ length: Number(o.jobs) }, async () => { for (let s; (s = queue.shift()); ) await one(s) }))
if (!only) {
  // Every endpoint in endpoints.txt must be called by some scenario.
  const shape = (p: string) => new RegExp(`^${p.replace(/:\w+/g, "[^/]+")}$`)
  const missing = fs.readFileSync(path.join(import.meta.dir, "endpoints.txt"), "utf8").trim().split("\n").filter((e) => ![...covered].some((c) => shape(e).test(c.split("?")[0]!)))
  if (missing.length) console.log(`endpoints no scenario calls:\n  ${missing.join("\n  ")}`)
}
console.log(`${same} ${o.record ? "recorded" : "same"}, ${failed} failed, ${((Date.now() - started) / 1000).toFixed(0)} s`)
process.exit(failed ? 1 : 0)
