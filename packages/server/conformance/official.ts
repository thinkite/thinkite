// Compares a server with what the official opencode 2.6.7 does where the trimmed copy behind `golden/` says nothing.
//   bun conformance/official.ts "<command with {port}>" <prefix> [part of a name]
//   bun conformance/official.ts --record [part of a name]     asks the installed opencode and writes the answers anew
//   bun conformance/official.ts "<command>" <prefix> "<name>" --on-purpose     keeps the answer of thinkite, where it is meant to differ
import fs from "node:fs"
import os from "node:os"
import { probes as database } from "./official/database"
import { probes as edges } from "./official/edges"
import { probes as tools } from "./official/model-and-tools"
import { probes as settings } from "./official/settings-and-api"
import { probes as turns } from "./official/turns"
import { Context } from "./lib/scenario"
import { Server } from "./lib/server"

const FILE = `${import.meta.dir}/official/answers.json`
const probes = { ...database, ...turns, ...tools, ...settings, ...edges }
const args = process.argv.slice(2)
const record = args[0] === "--record"
const only = record ? args[1] : args[2]
const target = record
  ? {
    command: `${import.meta.dir}/official/serve.sh ${
      process.env.OPENCODE_BIN ?? `${os.homedir()}/.opencode/bin/opencode`
    } {port}`,
    prefix: "OPENCODE",
  }
  : { command: args[0]!, prefix: args[1]! }

/** Without folders, IDs and ports, which are others every time. */
function plain(server: Server, value: unknown) {
  const text = JSON.stringify(value) ?? "null"
  return JSON.parse(
    text
      .replaceAll(server.root, "<root>")
      .replaceAll(server.root.replace(/^\/private/, ""), "<root>")
      // Our files with settings have another name.
      .replace(/\.thinkite\b/g, ".opencode")
      .replace(/\bthinkite\.json/g, "opencode.json")
      .replace(/ses_[0-9a-zA-Z]{26}/g, "<session>")
      .replace(/127\.0\.0\.1:\d+/g, "<address>")
      // Each language has its own words for an error of the system.
      .replace(/EEXIST: file already exists, mkdir '[^']*'|File exists \(os error 17\)/g, "<exists>"),
  )
}

const jobs = Object.entries(probes).filter(([name]) => !only || name.includes(only))
const found: Record<string, unknown> = {}
const names = jobs.map(([name]) => name)
const work = async () => {
  for (let job; (job = jobs.shift());) {
    const [name, probe] = job
    const server = new Server(target)
    Object.assign(server.config, probe.config?.(server) ?? {})
    probe.prepare?.(server)
    try {
      await server.start()
      found[name] = plain(server, await probe.run(new Context(server)))
    } catch (error) {
      found[name] = `failed: ${String(error).slice(0, 400)}`
    } finally {
      await server.close()
    }
  }
}
await Promise.all(Array.from({ length: 6 }, work))

const known = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {}
if (record) {
  const failed = names.filter((name) => String(found[name]).startsWith("failed: "))
  for (const name of failed) {
    console.log(`${name}: ${found[name]}`.slice(0, 500))
    delete found[name]
  }
  const all = { ...known, ...found }
  const sorted = Object.fromEntries(Object.keys(probes).filter((name) => name in all).map((name) => [name, all[name]]))
  fs.writeFileSync(FILE, JSON.stringify(sorted, null, 1) + "\n")
  console.log(`${Object.keys(found).length} answers written, ${failed.length} failed`)
  process.exit(failed.length ? 1 : 0)
}

/** Where two answers differ. */
function differences(wanted: any, got: any, at = ""): string[] {
  if (Bun.deepEquals(wanted, got)) return []
  const both = [wanted, got].every((value) => value && typeof value === "object")
  if (!both || Array.isArray(wanted) !== Array.isArray(got)) {
    return [`  ${at || "."}\n    opencode: ${JSON.stringify(wanted)}\n    here:     ${JSON.stringify(got)}`]
  }
  return [...new Set([...Object.keys(wanted), ...Object.keys(got)])].flatMap((key) =>
    differences(wanted[key], got[key], `${at}.${key}`)
  )
}
if (args[3] === "--on-purpose") {
  if (!only || names.some((name) => String(found[name]).startsWith("failed: "))) throw new Error("not that")
  fs.writeFileSync(FILE, JSON.stringify({ ...known, ...found }, null, 1) + "\n")
  console.log(`${names.length} answers of thinkite kept`)
  process.exit(0)
}
let wrong = 0
for (const name of names) {
  const different = differences(known[name], found[name])
  if (!different.length) continue
  wrong++
  console.log(`DIFFERENT ${name}\n${different.join("\n").slice(0, 3000)}`)
}
console.log(`${names.length - wrong} of ${names.length} like opencode`)
process.exit(wrong ? 1 : 0)
