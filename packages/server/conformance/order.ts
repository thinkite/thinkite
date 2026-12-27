// What happens when one thing gets in between two others. The server is held at a certain place, something is done, and then the
// server goes on. It has to be built with the feature `pauses`.
//   bun conformance/order.ts "<command with {port}>" <prefix> ["a part of a name"]
import { Database } from "bun:sqlite"
import { Context } from "./lib/scenario"
import { Server, sleep } from "./lib/server"

const [command, prefix, only = ""] = process.argv.slice(2) as [string, string, string?]
type Check = (ok: unknown, what: string) => void

/** One server with its pauses. */
class Stage extends Context {
  /** Complaints of the server that belong to the case. */
  expected?: RegExp
  /** Whoever comes there next stays until `release`. */
  async hold(place: string, id?: string) {
    const name = id ? `${place}:${id}` : place
    const set = (action: string) => fetch(`${this.server.base}/pause/${name}`, { method: "POST", headers: this.server.headers, body: action })
    const answer = await set("1*pause")
    if (answer.status !== 204) throw new Error("the server has no pauses; build it with --features pauses")
    return {
      reached: () =>
        this.server.until(`somebody at ${name}`, async () => ((await (await fetch(`${this.server.base}/pause/${name}`, { headers: this.server.headers })).json()) as number) > 0),
      release: () => set("off"),
    }
  }
  stop = (id: string) => this.server.fetch("POST", `/api/session/${id}/interrupt`, {})
  remove = (id: string) => this.server.fetch("DELETE", `/api/session/${id}`)
  send = (id: string, text: string, more: object = {}) => this.server.fetch("POST", `/api/session/${id}/prompt`, { text, ...more })
  waiting = async (id: string) => (await this.quiet("GET", `/api/session/${id}/inbox`)).length as number
  jobs = async (id: string) => (await this.quiet("GET", `/api/experimental/job?sessionID=${id}`)) as any[]
  /** What the model has said in this session. */
  said = async (id: string) =>
    (await this.messages(id)).filter((m) => m.type === "assistant").map((m) => (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join(""))
  outcomes = async (id: string) => (await this.messages(id)).filter((m) => m.type === "idle").map((m) => m.outcome)
  /** Waits until nobody works on it, however often it begins anew. */
  async calm(id: string) {
    let same = 0
    await this.server.until("rest", async () => (same = (await this.active(id)) ? 0 : same + 1) > 5)
  }
  /** The server ends and comes back. `pauses` are there from its first moment on. */
  async restart(pauses = "") {
    await this.server.kill("SIGTERM")
    this.server.target.command = pauses ? `env 'PAUSES=${pauses}' ${command}` : command
    await this.server.start()
  }
}

/** A promise and whether it is settled yet. */
const watch = <T>(promise: Promise<T>) => {
  const state = { done: false, promise: promise.finally(() => (state.done = true)) }
  return state
}
const child = (prompt: string, more: object = {}) => `DO subagent ${JSON.stringify({ agent: "general", description: "d", prompt, ...more })}`

const cases: Record<string, (t: Stage, check: Check) => Promise<void>> = {
  "a message after a stop, while the work is about to rest": async (t, check) => {
    const id = await t.session()
    const quiet = await t.hold("quiet", id)
    await t.send(id, "one")
    await quiet.reached()
    await t.stop(id)
    await t.send(id, "two")
    await quiet.release()
    await t.calm(id)
    check((await t.said(id)).at(-1) === "You said: two", `the second message was answered: ${await t.said(id)}`)
    check((await t.waiting(id)) === 0, "nothing waits")
  },
  "a message while the work is about to rest": async (t, check) => {
    const id = await t.session()
    const quiet = await t.hold("quiet", id)
    await t.send(id, "one")
    await quiet.reached()
    await t.send(id, "two")
    await quiet.release()
    await t.calm(id)
    check((await t.said(id)).join() === "You said: one,You said: two", `both were answered: ${await t.said(id)}`)
  },
  "a message as the work ends": async (t, check) => {
    for (const place of ["end", "rest"]) {
      const id = await t.session()
      const hold = await t.hold(place, id)
      await t.send(id, "one")
      await hold.reached()
      await t.send(id, "two")
      await hold.release()
      await t.calm(id)
      check((await t.said(id)).join() === "You said: one,You said: two", `at ${place}, both were answered: ${await t.said(id)}`)
    }
  },
  "a message as the work fails": async (t, check) => {
    const id = await t.session()
    const failed = await t.hold("failed", id)
    await t.send(id, "DO fail 400")
    await failed.reached()
    await t.send(id, "two")
    await failed.release()
    await t.calm(id)
    check((await t.said(id)).at(-1) === "You said: two", `the next message was answered: ${await t.said(id)}`)
  },
  "a stop as the work fails": async (t, check) => {
    const id = await t.session()
    const failed = await t.hold("failed", id)
    await t.send(id, "DO fail 400")
    await failed.reached()
    await t.send(id, "two", { delivery: "queue" })
    await t.stop(id)
    await failed.release()
    await t.calm(id)
    check((await t.waiting(id)) === 1, "what waits is left alone after a stop")
    await t.send(id, "three")
    await t.calm(id)
    check((await t.waiting(id)) === 0, "and goes on with the next message")
  },
  "a stop between a message and the start of the work": async (t, check) => {
    const id = await t.session()
    const begin = await t.hold("begin", id)
    await t.send(id, "one")
    await begin.reached()
    await t.stop(id)
    await begin.release()
    await t.calm(id)
    check((await t.waiting(id)) === 1 && !(await t.said(id)).length, "it waits after the stop")
    await t.send(id, "two")
    await t.calm(id)
    check((await t.waiting(id)) === 0, "and is delivered with the next one")
  },
  "a stop and a message before the work begins": async (t, check) => {
    const id = await t.session()
    const begin = await t.hold("begin", id)
    await t.send(id, "one")
    await begin.reached()
    await t.stop(id)
    await t.send(id, "two")
    await begin.release()
    await t.calm(id)
    check((await t.waiting(id)) === 0 && (await t.said(id)).length === 1, `both were delivered: ${await t.waiting(id)} wait, ${await t.said(id)}`)
  },
  "a message just before a stop": async (t, check) => {
    const id = await t.session()
    await t.send(id, "DO slow")
    await t.streaming(id)
    const stop = await t.hold("stop", id)
    const stopping = watch(t.stop(id))
    await stop.reached()
    await t.send(id, "two")
    await stop.release()
    await stopping.promise
    await t.calm(id)
    check((await t.waiting(id)) === 1, "it was called off as well")
    await t.send(id, "three")
    await t.calm(id)
    check((await t.waiting(id)) === 0, "and goes on with the next one")
  },
  "a message as somebody leaves": async (t, check) => {
    const id = await t.session()
    const leave = await t.hold("leave", id)
    await t.send(id, "one")
    await leave.reached()
    await t.send(id, "two")
    await leave.release()
    await t.calm(id)
    check((await t.said(id)).join() === "You said: one,You said: two", `both were answered: ${await t.said(id)}`)
  },
  "a stop as somebody sees that it rings again": async (t, check) => {
    const id = await t.session()
    const rest = await t.hold("rest", id)
    await t.send(id, "one")
    await rest.reached()
    await t.send(id, "two")
    const leave = await t.hold("leave", id)
    await rest.release()
    await leave.reached()
    await t.stop(id)
    await leave.release()
    await t.calm(id)
    check((await t.waiting(id)) === 1 && (await t.said(id)).length === 1, "the second message waits")
    check((await t.outcomes(id)).length === 1, "and nothing says that work on it began")
  },
  "a stop just before messages are delivered": async (t, check) => {
    const id = await t.session()
    const deliver = await t.hold("deliver", id)
    await t.send(id, "one")
    await deliver.reached()
    await t.stop(id)
    await deliver.release()
    await t.calm(id)
    check((await t.waiting(id)) === 1 && !t.seen("one"), "the message still waits, and the model has not seen it")
    await t.send(id, "two")
    await t.calm(id)
    check((await t.waiting(id)) === 0, "both are delivered with the next one")
  },
  "a message is withdrawn just before it is delivered": async (t, check) => {
    const id = await t.session()
    const deliver = await t.hold("deliver", id)
    const sent = (await t.send(id, "one")).body.data
    await deliver.reached()
    await t.server.fetch("DELETE", `/api/session/${id}/inbox/${sent.id}`)
    await deliver.release()
    await t.calm(id)
    check(!t.model.asked.some((a) => a.session === id), "the model is not asked")
    check(!(await t.active(id)), "nobody works")
  },
  "a stop just before the server ends": async (t, check) => {
    const id = await t.session()
    await t.send(id, "DO slow")
    await t.streaming(id)
    await fetch(`${t.server.base}/pause/end:${id}`, { method: "POST", headers: t.server.headers, body: "1*sleep(700)" })
    await t.stop(id)
    await t.restart()
    await sleep(500)
    await t.calm(id)
    check((await t.said(id)).length === 1, `the work was not taken up again: ${(await t.said(id)).length} answers`)
    check((await t.outcomes(id)).join() === "interrupted", `it was interrupted once: ${await t.outcomes(id)}`)
  },
  "a stop before the next server has taken up the work": async (t, check) => {
    const id = await t.session()
    await t.send(id, "DO slow")
    await t.streaming(id)
    await t.restart("begin=1*sleep(1500)")
    const before = t.model.asked.length
    check((await t.stop(id)).body.interrupted, "there was something to stop")
    await sleep(1700)
    await t.calm(id)
    await t.restart()
    await sleep(500)
    await t.calm(id)
    check(t.model.asked.length === before, `the model was asked ${t.model.asked.length - before} times after the stop`)
  },
  "a subagent is called off before it begins": async (t, check) => {
    const id = await t.session()
    const deliver = await t.hold("deliver", id)
    await t.send(id, child("hello"))
    await deliver.reached()
    const begin = await t.hold("begin")
    await deliver.release()
    await begin.reached()
    const [job] = await t.jobs(id)
    const cancel = watch(t.server.fetch("POST", `/api/experimental/job/${job.id}/cancel`))
    await sleep(200)
    await begin.release()
    await sleep(1000)
    check(cancel.done, "the call comes back")
    await t.calm(id)
    check((await t.jobs(id)).length === 0, "no work is left")
    check(!t.model.asked.some((a) => a.session === job.id), "the subagent never began")
    check(!t.server.events.some((e) => e.type.startsWith("session.execution.") && e.data.sessionID === job.id), "so nothing says that it ended")
    check(t.model.asked.filter((a) => a.session === id).at(-1)?.last.includes("Subagent cancelled"), "its parent was told")
  },
  "the user stops a subagent before it begins": async (t, check) => {
    const id = await t.session()
    const deliver = await t.hold("deliver", id)
    await t.send(id, child("hello"))
    await deliver.reached()
    const begin = await t.hold("begin")
    await deliver.release()
    await begin.reached()
    const [job] = await t.jobs(id)
    await t.stop(job.id)
    await begin.release()
    await t.server.until("the end of the subagent", async () => (await t.jobs(id)).length === 0, 5000)
    await t.calm(id)
    check(!t.model.asked.some((a) => a.session === job.id), "the subagent never began")
    check(t.model.asked.filter((a) => a.session === id).at(-1)?.last.includes("Subagent cancelled"), "its parent was told")
  },
  "a mistake of ours in the middle of the work": async (t, check) => {
    t.expected = /panicked|Unexpected server error/
    const id = await t.session()
    const break_ = (place: string) => fetch(`${t.server.base}/pause/${place}:${id}`, { method: "POST", headers: t.server.headers, body: "1*panic" })
    for (const place of ["deliver", "end"]) {
      await break_(place)
      await t.send(id, place)
      await t.calm(id)
      check(!(await t.active(id)), `it does not stay busy after ${place}`)
    }
    check((await t.outcomes(id))[0] === "failed", `the work failed: ${await t.outcomes(id)}`)
    await t.send(id, "two")
    await t.calm(id)
    check((await t.said(id)).at(-1) === "You said: two", `it works again: ${await t.said(id)}`)
    check((await t.waiting(id)) === 0, "nothing waits")
  },
  "one session cannot be read at the start": async (t, check) => {
    t.expected = /cannot go on with/
    const [bad, good] = [await t.session(), await t.session()]
    for (const id of [bad, good]) {
      await t.send(id, "DO slow")
      await t.streaming(id)
    }
    await t.server.kill("SIGKILL")
    const db = new Database(t.server.database)
    const [{ model }] = db.query("select model from session_v2 where id = ?").all(bad) as any[]
    const set = (value: unknown) => db.query("update session_v2 set model = ? where id = ?").run(value as string, bad)
    set('"nonsense"')
    await t.server.start()
    await t.calm(good)
    check((await t.outcomes(good)).at(-1) === "succeeded", `the other one goes on: ${await t.outcomes(good)}`)
    await t.server.kill("SIGTERM")
    set(model)
    db.close()
    await t.server.start()
    await t.calm(bad)
    check((await t.outcomes(bad)).at(-1) === "succeeded", `the next server goes on with it: ${await t.outcomes(bad)}`)
  },
  "a session is deleted before its subagent begins": async (t, check) => {
    const id = await t.session()
    const deliver = await t.hold("deliver", id)
    await t.send(id, child("hello"))
    await deliver.reached()
    const begin = await t.hold("begin")
    await deliver.release()
    await begin.reached()
    const [job] = await t.jobs(id)
    const gone = watch(t.remove(id))
    await sleep(200)
    await begin.release()
    check((await gone.promise).status === 204, "it was deleted")
    for (const s of [id, job.id]) check((await t.server.fetch("GET", `/api/session/${s}`)).status === 404, `${s} is gone`)
  },
  "a session is deleted while a message is on its way": async (t, check) => {
    const id = await t.session()
    const send = await t.hold("send", id)
    const sending = watch(t.send(id, "one"))
    await send.reached()
    check((await t.remove(id)).status === 204, "it was deleted")
    await send.release()
    check((await sending.promise).status === 404, `the message was refused: ${(await sending.promise).status}`)
    await sleep(200)
    check(!t.model.asked.length, "the model is not asked")
  },
  "a message for a session that is almost gone": async (t, check) => {
    const id = await t.session()
    await t.send(id, "one")
    await t.calm(id)
    const remove = await t.hold("delete", id)
    const gone = watch(t.remove(id))
    await remove.reached()
    check((await t.send(id, "two")).status === 404, "it was refused")
    await remove.release()
    check((await gone.promise).status === 204, "it was deleted")
  },
  "a subagent reports while its parent is about to rest": async (t, check) => {
    const id = await t.session()
    await t.send(id, child("DO later child"))
    const quiet = await t.hold("quiet", id)
    await quiet.reached()
    await t.server.until("the report", async () => (await t.jobs(id)).length === 0)
    await quiet.release()
    await t.calm(id)
    check((await t.waiting(id)) === 0, "the report was delivered")
    check(t.model.asked.filter((a) => a.session === id).length === 3, `the parent has heard it: asked ${t.model.asked.filter((a) => a.session === id).length} times`)
  },
  "messages are taken back while one is on its way": async (t, check) => {
    const id = await t.session()
    await t.send(id, "one")
    await t.calm(id)
    const first = (await t.messages(id)).find((m) => m.type === "user")
    const send = await t.hold("send", id)
    const sending = watch(t.send(id, "two"))
    await send.reached()
    const staging = watch(t.server.fetch("POST", `/api/session/${id}/revert/stage`, { messageID: first.id }))
    await sleep(200)
    await send.release()
    check((await sending.promise).status === 200, "the message was taken")
    const staged = (await staging.promise).status
    await t.calm(id)
    if (staged === 200) await t.send(id, "three")
    await t.calm(id)
    check((await t.waiting(id)) === 0, `nothing is stuck (taking back: ${staged})`)
  },
  "a summary is asked for while the work is about to rest": async (t, check) => {
    const id = await t.session()
    await t.send(id, "one")
    await t.calm(id)
    const quiet = await t.hold("quiet", id)
    await t.send(id, "two")
    await quiet.reached()
    await t.server.fetch("POST", `/api/session/${id}/compact`, {})
    await quiet.release()
    await t.calm(id)
    check((await t.messages(id)).some((m) => m.type === "compaction" && m.status === "completed"), "there is a summary")
    check((await t.waiting(id)) === 0, "nothing waits")
  },
}

let bad = 0
const chosen = Object.entries(cases).filter(([name]) => name.includes(only))
const queue = [...chosen]
const play = async ([name, run]: (typeof chosen)[number]) => {
  const server = new Server({ command, prefix }, { permissions: [{ action: "*", resource: "*", effect: "allow" }] })
  const problems: string[] = []
  try {
    await server.start()
    const stage = new Stage(server)
    await run(stage, (ok, what) => void (ok || problems.push(`not so: ${what}`)))
    await server.kill("SIGTERM")
    const db = new Database(server.database, { readwrite: true })
    const rows = (query: string) => (db.query(query).get() as { n: number }).n
    if (rows("select count(*) n from job")) problems.push("a job is left in the database")
    if (rows("select count(*) n from session_v2 where time_suspended is not null")) problems.push("a session is still claimed")
    db.close()
    const complaints = server.log().split("\n").filter((l) => /ERROR|panicked/.test(l) && !stage.expected?.test(l))
    if (complaints.length) problems.push(...complaints.slice(0, 3))
  } catch (error) {
    problems.push(String(error))
  } finally {
    await server.close()
  }
  if (problems.length) bad++
  console.log(`${problems.length ? "BROKEN" : "ok    "} ${name}`)
  for (const problem of problems) console.log(`    ${problem.slice(0, 400)}`)
}
await Promise.all(Array.from({ length: Number(process.env.JOBS ?? 6) }, async () => { for (let next; (next = queue.shift()); ) await play(next) }))
console.log(`${chosen.length - bad} of ${chosen.length} as they should be`)
process.exit(bad ? 1 : 0)
