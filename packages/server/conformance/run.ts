// Compares a server with the recorded behaviour. See README.md.
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { runScenario, type Scenario } from "./lib/scenario"

const { values: o } = parseArgs({
  options: {
    server: { type: "string" }, prefix: { type: "string", default: "OPENCODE" }, only: { type: "string" }, jobs: { type: "string", default: "5" },
    golden: { type: "string", default: path.join(import.meta.dir, "golden") }, record: { type: "boolean", default: false },
    "no-database": { type: "boolean", default: false }, keep: { type: "boolean", default: false }, lines: { type: "string", default: "40" },
  },
})
if (!o.server) throw new Error('give the command that starts the server, for example --server "bun /path/serve.ts --port {port} --resume"')
const scenarios: Scenario[] = []
for (const file of fs.readdirSync(path.join(import.meta.dir, "scenarios")).sort()) scenarios.push(...((await import(`./scenarios/${file}`)) as { default: Scenario[] }).default)
const only = o.only?.split(",")
const chosen = scenarios.filter((s) => !only || only.some((w) => s.name.includes(w)))
const out = path.join(import.meta.dir, "out")
/** JSON objects have no order, so the order of their fields is not compared. That of lists is. */
const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => [key, sorted(inner)]))
}
for (const dir of [out, o.golden]) fs.mkdirSync(dir, { recursive: true })
const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-")
const started = Date.now()
let same = 0, failed = 0
const covered = new Set<string>(["GET /api/event"])

async function one(s: Scenario) {
  const began = Date.now()
  const report = (mark: string, detail = "") => console.log(`${mark} ${s.name} (${((Date.now() - began) / 1000).toFixed(1)} s)${detail ? "\n" + detail.replace(/^/gm, "    ") : ""}`)
  try {
    const result = await runScenario(s, { command: o.server!, prefix: o.prefix }, { database: !o["no-database"], keep: o.keep, used: covered })
    for (const step of result.steps) for (const c of step.calls) if (!c.do.startsWith("note")) covered.add(c.do.split("?")[0]!)
    const golden = path.join(o.golden, `${slug(s.name)}.json`), actual = path.join(o.record ? o.golden : out, `${slug(s.name)}.json`)
    const recording = JSON.stringify(result, null, 1) + "\n"
    if (o.record) { fs.writeFileSync(golden, recording); same++; return report("recorded") }
    if (!fs.existsSync(golden)) { failed++; return report("NO RECORDING") }
    let expected = JSON.parse(fs.readFileSync(golden, "utf8"))
    if (o["no-database"]) { delete expected.database; expected = expected }
    const text = JSON.stringify(sorted(result), null, 1) + "\n"
    fs.writeFileSync(actual, text)
    const wanted = path.join(out, `${slug(s.name)}.expected.json`)
    fs.writeFileSync(wanted, JSON.stringify(sorted(expected), null, 1) + "\n")
    const diff = Bun.spawnSync(["diff", "-U4", wanted, actual]).stdout.toString()
    if (!diff) { fs.rmSync(wanted); same++; return report("same     ") }
    failed++
    const lines = diff.split("\n").slice(2), limit = Number(o.lines)
    report("DIFFERENT", lines.slice(0, limit).join("\n") + (lines.length > limit ? `\n… ${lines.length - limit} more lines: diff -U4 ${wanted} ${actual}` : ""))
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
