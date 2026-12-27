// Things that happen at the same moment, which recordings cannot cover because their order differs each time.
//   bun conformance/races.ts "<command with {port}>" <prefix>
import { Database } from "bun:sqlite"
import { Server, sleep } from "./lib/server"

const [command, prefix] = process.argv.slice(2) as [string, string]
const problems: string[] = []
const check = (ok: unknown, what: string) => { if (!ok) problems.push(what) }
const random = (n: number) => Math.floor(Math.random() * n)
const open = () => new Server({ command, prefix }, { permissions: [{ action: "*", resource: "*", effect: "allow" }] })
const create = async (s: Server) => (await s.fetch("POST", "/api/session", { title: "t" })).body.data.id as string
const say = (s: Server, id: string, text: string) => s.fetch("POST", `/api/session/${id}/prompt`, { text })
const busy = async (s: Server) => Object.keys((await s.fetch("GET", "/api/session/active")).body.data)

/** Every row must belong to a session that is still there. */
function orphans(s: Server) {
  const db = new Database(s.database, { readwrite: true })
  for (const table of ["session_message", "session_part", "session_inbox", "instruction_state"]) {
    const key = table === "session_part" ? "(SELECT session_id FROM session_message m WHERE m.id = message_id)" : "session_id"
    const n = (db.query(`SELECT count(*) AS n FROM ${table} WHERE ${key} IS NULL OR ${key} NOT IN (SELECT id FROM session_v2)`).get() as { n: number }).n
    check(n === 0, `${n} rows left in ${table}`)
  }
  check((db.query("PRAGMA integrity_check").get() as any).integrity_check === "ok", "the database is damaged")
  db.close()
}

const SCRIPT = `DO execute ${JSON.stringify({ code: 'await Promise.all([tools.read({ path: "a.txt" }), tools.shell({ command: "sleep 0.1" })]); while (Date.now() % 100); return 1' })}`

async function deleting() {
  const s = open()
  try {
    await s.start()
    await Promise.all(Array.from({ length: 40 }, async (_, i) => {
      const id = await create(s)
      await say(s, id, ["DO slow", 'DO shell {"command":"sleep 5.0721"}', "hello", 'DO read {"path":"a.txt"}', SCRIPT][i % 5]!)
      await sleep(random(150))
      const answers = await Promise.all([s.fetch("DELETE", `/api/session/${id}`), ...[0, 1, 2].map(async () => { await sleep(random(20)); return say(s, id, "one more") })])
      check(answers[0]!.status === 204, `delete: ${answers[0]!.status}`)
      check(answers.slice(1).every((a) => a.status === 200 || a.status === 404), `messages: ${answers.map((a) => a.status)}`)
      check((await s.fetch("GET", `/api/session/${id}`)).status === 404, "a deleted session is still there")
    }))
    await s.until("rest", async () => (await busy(s)).length === 0, 8000).catch(async (error) => {
      const left = await busy(s)
      const seen = left.map((id) => `${id}: ${s.events.filter((e) => e.data?.sessionID === id).slice(-6).map((e) => e.type).join(", ")}; the model was asked ${s.model.asked.filter((a) => a.session === id).map((a) => a.last.slice(0, 60)).join(" | ")}`)
      throw new Error(`${error.message}: ${seen.join("\n")}`)
    })
    await sleep(300)
    check(s.processes("sleep 5.0721").length === 0, "commands of deleted sessions still run")
    await s.kill("SIGTERM")
    orphans(s)
    const complaints = s.log().split("\n").filter((l) => /ERROR|panicked/.test(l))
    check(complaints.length === 0, `the log complains: ${complaints.slice(0, 3).join("\n")}`)
  } finally { await s.close() }
}

async function killing() {
  const s = open()
  try {
    await s.start()
    const ids = await Promise.all(Array.from({ length: 8 }, () => create(s)))
    for (let round = 0; round < 8; round++) {
      await Promise.all(ids.map((id, i) => say(s, id, ["hello", 'DO read {"path":"a.txt"}', 'DO shell {"command":"sleep 0.05; echo x"}', 'DO write {"path":"n.txt","content":"x"}', SCRIPT][(i + round) % 5]!)))
      await sleep(random(250))
      await s.kill(round % 3 ? "SIGKILL" : "SIGTERM")
      await s.start()
    }
    await s.until("rest", async () => (await busy(s)).length === 0, 15000)
    for (const id of ids) {
      const said = "the last word"
      await say(s, id, said)
      await s.fetch("POST", `/api/experimental/session/${id}/wait`)
      const all = (await s.fetch("GET", `/api/session/${id}/message?order=asc&limit=200`)).body.data as any[]
      check(all.filter((m) => m.type === "user").length === 9, `${all.filter((m) => m.type === "user").length} messages instead of 9`)
      check((await s.fetch("GET", `/api/session/${id}/inbox`)).body.data.length === 0, "messages still wait")
      const open = all.flatMap((m) => m.content ?? []).filter((p: any) => p.type === "tool" && !["completed", "error"].includes(p.state.status))
      check(open.length === 0, "a tool call was left open")
      check(all.filter((m) => m.type === "assistant").every((m) => m.time.completed), "an answer was left open")
      check(all.findLast((m) => m.type === "assistant")?.content?.some((p: any) => p.type === "text"), "no last answer")
    }
    await s.kill("SIGTERM")
    orphans(s)
  } finally { await s.close() }
}

const results = await Promise.allSettled([deleting(), killing(), deleting(), killing()])
for (const r of results) if (r.status === "rejected") problems.push(String(r.reason?.stack ?? r.reason).slice(0, 1500))
console.log(problems.length ? [...new Set(problems)].join("\n") : "no problems")
process.exit(problems.length ? 1 : 0)
