// Random clicks: several sessions, random operations, random pauses, and now and then a crash. Whatever the order was, the
// rules at the bottom must hold. A seed repeats the same choices (not the same timing).
import { Database } from "bun:sqlite"
import { parseArgs } from "node:util"
import { Context } from "./lib/scenario"
import { Server, sleep, type Event } from "./lib/server"

const { values: o } = parseArgs({ options: {
  server: { type: "string" }, prefix: { type: "string", default: "OPENCODE" }, seeds: { type: "string", default: "1-12" }, steps: { type: "string", default: "45" },
  jobs: { type: "string", default: "6" }, crash: { type: "boolean", default: false }, keep: { type: "boolean", default: false }, verbose: { type: "boolean", default: false },
} })
if (!o.server) throw new Error("give --server")

function random(seed: number) {
  let s = seed * 2654435761 >>> 0
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return { next, pick: <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! }
}
const SCRIPTS = [
  'const r = await Promise.allSettled([tools.read({ path: "a.txt" }), tools.shell({ command: "printf one" }), tools.shell({ command: "printf two" })]); return r.map((x) => x.status)',
  'const from = Date.now(); while (Date.now() - from < 700); return search("anything").remaining',
  'tools.shell({ command: "sleep 60" }); return (await tools.shell({ command: "sleep 0.5; echo done" })).output',
  'return await tools.question({ questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: "a" }] }] })',
  'await tools.shell({ command: "sleep 0.4", background: true }); await tools.subagent({ agent: "general", description: "d", prompt: "DO later child" }); return "sent"',
]
const ASK = 'DO question {"questions":[{"question":"Which?","header":"Pick","options":[{"label":"A","description":"a"},{"label":"B","description":"b"}]}]}'

async function play(seed: number): Promise<string[]> {
  const { next, pick } = random(seed)
  const server = new Server({ command: o.server!.replaceAll("{seed}", String(seed)), prefix: o.prefix })
  const t = new Context(server)
  const log: string[] = [], broken: string[] = []
  const say = (line: string) => { log.push(line); if (o.verbose) console.log(`[${seed}] ${line}`) }
  const events: Event[] = []
  const sessions: string[] = [], deleted = new Set<string>(), withdrawn = new Map<string, string>(), sent = new Map<string, string>()
  let crashes = 0, words = 0, stuck = 0
  const keepEvents = () => events.push(...server.events)
  try {
    await server.start()
    const open = () => sessions.filter((s) => !deleted.has(s))
    const create = async () => { sessions.push((await server.fetch("POST", "/api/session", { title: `s${sessions.length}`, model: { providerID: "fake", id: "fake" }, location: { directory: t.project } })).body.data.id) }
    for (let i = 0; i < 3; i++) await create()
    const act = async (name: string, method: string, url: string, body?: unknown) => {
      const reply = await server.fetch(method, url, body)
      say(`${name} -> ${reply.status}`)
      if (reply.status >= 500 && reply.status !== 503) broken.push(`${name}: ${method} ${url} answered ${reply.status} ${JSON.stringify(reply.body).slice(0, 200)}`)
      return reply
    }
    const operations: Record<string, [number, () => Promise<unknown>]> = {
      message: [6, async () => {
        const s = pick(open()), word = `unique-${seed}-${++words}`
        const kind = pick(["text", "command", "command", "read", "question", "slow", "script", "script", "background", "background", "subagent", "subagent", "asking subagent", "later"])
        const text = { text: `say ${word}`, command: `${word}\nDO shell {"command":"printf ${word}"}`, read: `${word}\nDO read {"path":"a.txt"}`, question: `${word}\n${ASK}`, slow: `${word}\nDO slow`, script: `${word}\nDO execute ${JSON.stringify({ code: pick(SCRIPTS) })}`, later: `DO later ${word}`,
          background: `${word}\nDO shell {"command":"sleep ${pick(["0.3", "1", "60"])}","background":true}`, subagent: `${word}\nDO subagent {"agent":"general","description":"d","prompt":"DO later child"}`,
          "asking subagent": `${word}\nDO subagent {"agent":"general","description":"d","prompt":"DO shell {\\"command\\":\\"printf child\\"}"}` }[kind]!
        const reply = await act(`message (${kind}) to ${sessions.indexOf(s)}`, "POST", `/api/session/${s}/prompt`, { text, delivery: pick(["steer", "steer", "queue"]) })
        if (reply.status === 200) sent.set(reply.body.data.id, word)
      }],
      answer: [7, async () => {
        const waiting = (await Promise.all((await everyone()).map(async (s) => (((await server.fetch("GET", `/api/session/${s}/permission`)).body.data ?? []) as any[]).map((p) => ({ s, p }))))).flat()
        if (waiting.length) { const { s, p } = pick(waiting); await act("answer a permission", "POST", `/api/session/${s}/permission/${p.id}/reply`, { decision: pick(["once", "once", "reject"]) }) }
      }],
      form: [3, async () => {
        const waiting = (await Promise.all(open().map(async (s) => (((await server.fetch("GET", `/api/session/${s}/form`)).body.data ?? []) as any[]).map((f) => ({ s, f }))))).flat()
        if (!waiting.length) return
        const { s, f } = pick(waiting)
        if (next() < 0.6) await act("answer a form", "POST", `/api/session/${s}/form/${f.id}/reply`, { answer: { [f.fields[0].key]: "A" } })
        else await act("dismiss a form", "DELETE", `/api/session/${s}/form/${f.id}`)
      }],
      stop: [3, () => { const s = pick(open()); return act(`stop ${sessions.indexOf(s)}`, "POST", `/api/session/${s}/interrupt${next() < 0.3 ? "?resume=true" : ""}`) }],
      withdraw: [3, async () => {
        const s = pick(open()), waiting = ((await server.fetch("GET", `/api/session/${s}/inbox`)).body.data ?? []) as any[]
        if (!waiting.length) return
        const m = pick(waiting), reply = await act("withdraw a message", "DELETE", `/api/session/${s}/inbox/${m.id}`)
        if (reply.status < 300 && sent.has(m.id)) withdrawn.set(m.id, sent.get(m.id)!)
      }],
      move: [1, async () => {
        const s = pick(open()), waiting = ((await server.fetch("GET", `/api/session/${s}/inbox`)).body.data ?? []) as any[]
        if (waiting.length) await act("move a message", "PATCH", `/api/session/${s}/inbox/${pick(waiting).id}`, { delivery: pick(["steer", "queue"]) })
      }],
      cancelJob: [2, async () => {
        const s = pick(open()), jobs = (await server.fetch("GET", `/api/experimental/job?sessionID=${s}`)).body.data ?? []
        if (jobs.length) await act("cancel a job", "POST", `/api/experimental/job/${pick(jobs as any[]).id}/cancel`)
      }],
      rename: [1, () => act("rename", "PATCH", `/api/session/${pick(open())}`, { title: `t${words}` })],
      rewind: [1, async () => {
        const s = pick(open()), users = ((await server.fetch("GET", `/api/session/${s}/message?order=asc&limit=100`)).body.data ?? []).filter((m: any) => m.type === "user")
        if (users.length) await act("rewind", "POST", `/api/session/${s}/revert/stage`, { messageID: pick(users as any[]).id })
      }],
      unrewind: [1, () => act("undo the rewind", "DELETE", `/api/session/${pick(open())}/revert`)],
      compact: [1, () => act("compact", "POST", `/api/session/${pick(open())}/compact`, {})],
      delete: [1, async () => { if (open().length < 2) return create(); const s = pick(open()); deleted.add(s)
        const done = act(`delete ${sessions.indexOf(s)}`, "DELETE", `/api/session/${s}`).then(() => true)
        // Known in opencode 2.6.7: a message that arrives during the delete starts a new turn, and the delete waits for it.
        for (let slow = false; !(await Promise.race([done, sleep(3000).then(() => false)])); ) {
          if (!slow) { slow = true; stuck++ }
          for (const p of (await server.fetch("GET", `/api/session/${s}/permission`)).body.data ?? []) await server.fetch("POST", `/api/session/${s}/permission/${p.id}/reply`, { decision: "reject" })
          for (const f of (await server.fetch("GET", `/api/session/${s}/form`)).body.data ?? []) await server.fetch("DELETE", `/api/session/${s}/form/${f.id}`)
          await server.fetch("POST", `/api/session/${s}/interrupt`)
        }
        await create()
      }],
    }
    /** All sessions the server knows, subagents included. */
    const everyone = async (): Promise<string[]> => (await t.quiet("GET", "/api/session?limit=200")).map((s: any) => s.id)
    const weighted = Object.values(operations).flatMap(([w, run]) => Array<() => Promise<unknown>>(w).fill(run))
    const crashAt = o.crash ? new Set([Math.floor(next() * 15) + 10, Math.floor(next() * 15) + 28]) : new Set()
    for (let i = 0; i < Number(o.steps); i++) {
      if (crashAt.has(i)) { say("crash"); keepEvents(); crashes++; await server.kill("SIGKILL"); await server.start(); continue }
      // Now and then two or three at the very same time.
      await Promise.all(Array.from({ length: next() < 0.25 ? pick([2, 3]) : 1 }, () => pick(weighted)()))
      await sleep(next() < 0.4 ? 0 : next() * 180)
    }
    // Let everything end: refuse what is asked, stop what never ends.
    say("settle")
    const settle = async () => {
      let calm = 0
      await server.until("everything to end", async () => {
        const all = await everyone()
        let busy = Object.keys(await t.quiet("GET", "/api/session/active")).length
        await Promise.all(all.map(async (s) => {
          for (const p of (await server.fetch("GET", `/api/session/${s}/permission`)).body.data ?? []) { busy++; await server.fetch("POST", `/api/session/${s}/permission/${p.id}/reply`, { decision: "reject" }) }
          for (const f of (await server.fetch("GET", `/api/session/${s}/form`)).body.data ?? []) { busy++; await server.fetch("DELETE", `/api/session/${s}/form/${f.id}`) }
          for (const j of (await server.fetch("GET", `/api/experimental/job?sessionID=${s}`)).body.data ?? []) { busy++; await server.fetch("POST", `/api/experimental/job/${j.id}/cancel`) }
        }))
        for (const a of server.model.asked.filter((a) => !a.done && !a.aborted && a.last.includes("DO slow"))) await server.fetch("POST", `/api/session/${a.session}/interrupt`)
        calm = busy ? 0 : calm + 1
        await sleep(60)
        return calm >= 6
      }, 40000)
    }
    await settle()
    // 10. Nobody is stuck: nothing rings unheard, and one more message reaches the model in every session and takes along all that waits.
    const unheard = () => {
      const db = new Database(server.database, { readonly: true })
      try { return (db.query("select id from session_v2 where doorbell = 1 and revert is null").all() as { id: string }[]).map((s) => s.id) } finally { db.close() }
    }
    for (const id of unheard()) broken.push(`rule 10: the doorbell of ${id} is not heard`)
    const told = await everyone()
    for (const s of told) await server.fetch("POST", `/api/session/${s}/prompt`, { text: `the last word to ${s}` })
    await settle()
    for (const id of unheard()) broken.push(`rule 10: the doorbell of ${id} is not heard after the last message`)
    for (const s of told) if (!server.model.asked.some((a) => a.session === s && JSON.stringify(a.body.messages).includes(`the last word to ${s}`))) broken.push(`rule 10: the last message in ${s} never reached the model`)
    await t.quietEvents(300)
    keepEvents()

    // ---- the rules ----
    const of = (type: string | RegExp) => events.filter((e) => (typeof type === "string" ? e.type === type : type.test(e.type)))
    const alive = (s: string) => !deleted.has(s)
    const stopped = new Set(of("session.execution.interrupted").map((e) => e.data.sessionID))
    const all = await everyone()
    // 1. A question is settled exactly once. A permission too, unless its session was stopped, deleted or crashed meanwhile.
    const settled = (types: RegExp, id: string) => of(types).filter((e) => (e.data.requestID ?? e.data.id ?? e.data.permissionID ?? e.data.formID) === id).length
    for (const e of of("permission.asked")) { const n = settled(/^permission\.replied$/, e.data.id); if (n > 1 || (n === 0 && !crashes && alive(e.data.sessionID) && !stopped.has(e.data.sessionID) && all.includes(e.data.sessionID))) broken.push(`rule 1: permission ${e.data.id} was settled ${n} times`) }
    for (const e of of("form.created")) { const f = e.data.form ?? e.data, n = settled(/^form\.(replied|cancelled)$/, f.id); if (n > 1 || (n === 0 && !crashes)) broken.push(`rule 1: form ${f.id} was settled ${n} times`) }
    // 2. Nothing waits in a session that is not busy: the loop above ended, so nothing waits at all. Deleted ones answer 404.
    for (const s of deleted) if ((await server.fetch("GET", `/api/session/${s}`)).status !== 404) broken.push(`rule 2: deleted session ${s} is still there`)
    // 3. Each tool call ends exactly once.
    const ended = new Map<string, number>()
    for (const e of of(/^session\.tool\.(success|failed)$/)) { const k = `${e.data.assistantMessageID} ${e.data.callID}`; ended.set(k, (ended.get(k) ?? 0) + 1) }
    for (const e of of("session.tool.called")) { const n = ended.get(`${e.data.assistantMessageID} ${e.data.callID}`) ?? 0; if (n > 1 || (n === 0 && !crashes && all.includes(e.data.sessionID))) broken.push(`rule 3: call ${e.data.callID} of ${e.data.assistantMessageID} ended ${n} times`) }
    // 4. Turns start and end in turn.
    const turn = new Map<string, boolean>()
    for (const e of of(/^session\.execution\.(started|succeeded|failed|interrupted)$/)) {
      const start = e.type.endsWith("started"), was = turn.get(e.data.sessionID) ?? false
      if (start === was && !crashes) broken.push(`rule 4: ${e.type} of ${e.data.sessionID} while the turn was ${was ? "running" : "over"}`)
      turn.set(e.data.sessionID, start)
    }
    // After a crash a short turn can end before the test listens again, and the turn of a subagent just stops.
    if (!crashes) for (const [s, running] of turn) if (running && all.includes(s)) broken.push(`rule 4: the turn of ${s} never ended`)
    // The endpoint answers 204 even when the message was already on its way, so only the event says that it was withdrawn.
    const cancelled = new Set(of("session.inbox.cancelled").map((e) => e.data.inboxID))
    for (const id of withdrawn.keys()) if (!cancelled.has(id)) withdrawn.delete(id)
    // 5. A message is handled once or withdrawn, never both. 6. The model never sees a withdrawn message.
    const handled = new Map<string, number>()
    for (const e of of("session.inbox.delivered")) handled.set(e.data.inboxID, (handled.get(e.data.inboxID) ?? 0) + 1)
    for (const [id, n] of handled) if (n > 1) broken.push(`rule 5: message ${id} was delivered ${n} times`)
    for (const [id, word] of withdrawn) {
      if (handled.has(id)) broken.push(`rule 5: message ${id} was withdrawn and delivered: ${events.filter((e) => JSON.stringify(e.data).includes(id)).map((e) => `${e.type} ${e.durable?.seq ?? ""}`).join(", ")}`)
      if (server.model.asked.some((a) => JSON.stringify(a.body.messages).includes(word + "\\n") || JSON.stringify(a.body.messages).includes(word + '"'))) broken.push(`rule 6: the model saw the withdrawn ${word}`)
    }
    // 7. One report for each piece of background work; "cancelled" when somebody ended it.
    const reports = new Map<string, number>()
    const texts = new Map<string, string>()
    for (const e of of("session.inbox.enqueued")) if (e.data.item.type === "synthetic") { const text = JSON.stringify(e.data.item); const id = text.match(/<background-result kind=\\"\w+\\" id=\\"(\w+)\\"/)?.[1]; if (id) { reports.set(id, (reports.get(id) ?? 0) + 1); texts.set(id, text) } }
    for (const [id, n] of reports) if (n !== 1) broken.push(`rule 7: background work ${id} was reported ${n} times`)
    if (!crashes) for (const e of of(/^session\.tool\.success$/)) { const id = JSON.stringify(e.data).match(/background \((?:shell|session) ID: (\w+)/)?.[1]; if (id && alive(e.data.sessionID) && all.includes(e.data.sessionID) && !reports.has(id)) broken.push(`rule 7: background work ${id} was never reported`) }
    // 9. What a client works out from the events equals what the server answers.
    if (!crashes) for (const s of all) {
      const now = await t.quiet("GET", `/api/session/${s}`), named = of("session.renamed").filter((e) => e.data.sessionID === s).at(-1)
      if (named && named.data.title !== now.title) broken.push(`rule 9: title of ${s}`)
      const messages = await t.quiet("GET", `/api/session/${s}/message?order=asc&limit=200`), known = new Map<string, any>(messages.map((m: any) => [m.id, m]))
      for (const e of of("session.text.ended").filter((e) => e.data.sessionID === s)) { const m = known.get(e.data.assistantMessageID); if (m && !JSON.stringify(m.content).includes(JSON.stringify(e.data.text))) broken.push(`rule 9: text of ${e.data.assistantMessageID}`) }
    }
    const before = new Map<string, Event>(), late = new Set<string>(), summed = new Set<string>()
    for (const e of events) if (e.durable) {
      const last = before.get(e.durable.aggregateID)
      // Known in opencode 2.6.7: a rewind that is still running when its session is deleted is recorded afterwards.
      if (last?.type === "session.deleted" && e.type === "session.revert.staged") { late.add(e.durable.aggregateID); continue }
      // The use of tokens by a compaction takes a number too but is not sent to clients. It is written down a little later.
      if (e.type.startsWith("session.compaction.")) summed.add(e.durable.aggregateID)
      const skipped = summed.has(e.durable.aggregateID) ? 2 : 1
      if (last && e.durable.seq !== last.durable.seq + skipped && e.durable.seq !== last.durable.seq + 1 && !crashes) broken.push(`rule 9: ${e.type} ${e.durable.seq} of ${e.durable.aggregateID} came after ${last.type} ${last.durable.seq}`)
      before.set(e.durable.aggregateID, e)
    }
    // 8. Nothing of a deleted session is left: no rows, no processes.
    await server.kill("SIGTERM")
    const db = new Database(server.database, { readwrite: true })
    for (const { name } of db.query("select name from sqlite_master where type='table'").all() as { name: string }[]) {
      const columns = (db.query(`pragma table_info("${name}")`).all() as { name: string }[]).map((c) => c.name).filter((c) => ["session_id", "aggregate_id"].includes(c) || (c === "id" && /^session/.test(name)))
      for (const column of columns) for (const s of deleted) if (!(late.has(s) && name === "event_sequence") && (db.query(`select count(*) n from "${name}" where "${column}" = ?`).get(s) as { n: number }).n) broken.push(`rule 8: ${name}.${column} still names deleted ${s}`)
    }
    db.close()
    await sleep(200)
    const left = server.processes().filter((p) => !p.includes("pgrep"))
    if (left.length) broken.push(`rule 8: processes left after the server closed: ${left.join(" | ").slice(0, 300)}`)
    say(`${events.length} events, ${of("session.execution.started").length} turns, ${sent.size} messages, ${withdrawn.size} withdrawn, ${deleted.size} deleted, ${reports.size} reports, ${of("permission.asked").length} permissions${late.size ? `, ${late.size} rewind recorded after a delete (known)` : ""}${stuck ? `, ${stuck} delete waited for a new turn (known)` : ""}`)
  } catch (error) {
    broken.push(`did not finish: ${error instanceof Error ? error.message : error}`)
  } finally {
    await server.close(o.keep || broken.length > 0)
  }
  const unique = [...new Set(broken)]
  console.log(`${unique.length ? "BROKEN" : "ok    "} seed ${seed}: ${log.at(-1)}`)
  if (unique.length) console.log([...unique.slice(0, 8).map((b) => `    ${b}`), `    kept: ${server.root}`, ...(o.verbose ? [] : [`    operations: ${log.join("; ").slice(0, 1500)}`])].join("\n"))
  return unique
}
const [first, last = first] = o.seeds!.split("-").map(Number)
const queue = Array.from({ length: last! - first! + 1 }, (_, i) => first! + i)
let bad = 0
const total = queue.length, began = Date.now()
await Promise.all(Array.from({ length: Number(o.jobs) }, async () => { for (let s; (s = queue.shift()) !== undefined; ) if ((await play(s)).length) bad++ }))
console.log(`${total - bad} of ${total} seeds kept every rule, ${((Date.now() - began) / 1000).toFixed(0)} s`)
process.exit(bad ? 1 : 0)
