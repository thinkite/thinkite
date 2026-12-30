import { scenario } from "../lib/scenario"

const allow = () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })
const report = (word: string) => (messages: any[]) => messages.some((m) => m.type === "synthetic" && JSON.stringify(m).includes(word))

export default [
  scenario("background command", async (t) => {
    const id = await t.session("background")
    const told = (word: string) => t.server.until("the report", async () => report(word)(await t.messages(id))).then(() => t.idle(id))
    await t.step("too slow, so it moves to the background", async () => {
      await t.run(id, 'DO shell {"command":"sleep 1.5; echo late-one","timeout":500}')
    })
    await t.step("its result wakes the session", () => told("late-one"))
    await t.step("started in the background", async () => {
      await t.run(id, 'DO shell {"command":"sleep 300","background":true}')
      await t.call("GET", `/api/experimental/job?sessionID=${id}`)
    })
    await t.step("stopping the session leaves it alone", async () => { await t.call("POST", `/api/session/${id}/interrupt`); await t.call("GET", `/api/experimental/job?sessionID=${id}`) })
    await t.step("cancel it", async () => {
      const [job] = await t.quiet("GET", `/api/experimental/job?sessionID=${id}`)
      await t.call("POST", `/api/experimental/job/${job.id}/cancel`); await told("Cancelled")
      await t.call("GET", `/api/experimental/job?sessionID=${id}`); await t.call("POST", `/api/experimental/job/${job.id}/cancel`)
    })
    await t.step("a failing one", async () => { await t.run(id, 'DO shell {"command":"sleep 1; echo oops; exit 3","background":true}'); await told("oops") })
    await t.step("history", () => t.history(id))
  }),

  scenario("progress of a command", async (t) => {
    const id = await t.session("progress")
    await t.step("its output is shown while it runs", async () => {
      await t.say(id, 'DO shell {"command":"echo part one; sleep 1.5; echo part two"}'); await t.answer(id, await t.permission(id), "once")
      const event = await t.server.until("progress", () => t.server.events.find((e) => e.type === "session.tool.progress" && e.data.metadata.shellID))
      const { id: _, ...seen } = event; t.note("progress", seen)
      const output = async () => (await t.server.fetch("GET", t.at(`/api/shell/${seen.data.metadata.shellID}/output`))).body
      await t.server.until("the first part", async () => JSON.stringify(await output()).includes("part one"))
      t.note("still running", await t.active(id)); t.note("output so far", await output())
      await t.idle(id)
    })
  }),

  scenario("subagent", async (t) => {
    const id = await t.session("parent")
    const child = () => t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}&order=desc&limit=5`))[0])
    const told = (word: string) => t.server.until("the report", async () => report(word)(await t.messages(id))).then(() => t.idle(id))
    await t.step("does its work and reports back", async () => {
      await t.say(id, 'DO subagent {"agent":"general","description":"Say hi","prompt":"DO later hi from the child"}'); await told("hi from the child")
    })
    await t.step("its own history", async () => { const kid = await child(); await t.call("GET", `/api/session/${kid.id}`); await t.history(kid.id) })
    await t.step("history of the parent", () => t.history(id))
    await t.step("an agent that does not exist", async () => { await t.say(id, 'DO subagent {"agent":"nobody","description":"x","prompt":"hi"}'); await t.idle(id) })
  }),

  scenario("stop a subagent", async (t) => {
    const id = await t.session("parent")
    await t.quiet("POST", `/api/session/${id}/prompt`, { text: 'DO subagent {"agent":"general","description":"Slow","prompt":"DO hang"}' })
    const kid = await t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}&order=desc&limit=5`))[0])
    await t.server.until("it to ask the model", () => t.model.asked.some((a) => a.last.includes("DO hang")))
    await t.idle(id); await t.quietEvents()
    await t.step("stopping the parent leaves it running", async () => { await t.call("POST", `/api/session/${id}/interrupt`); t.note("still running", await t.active(kid.id)); await t.call("GET", `/api/experimental/job?sessionID=${id}`) })
    await t.step("stopping it tells the parent", async () => {
      await t.call("POST", `/api/session/${kid.id}/interrupt`)
      await t.server.until("the report", async () => (await t.messages(id)).some((m) => m.type === "synthetic")); await t.idle(id); await t.idle(kid.id)
    })
  }),

  scenario("a subagent and its commands", async (t) => {
    const id = await t.session("parent"), notes = async () => (await t.messages(id)).filter((m) => m.type === "synthetic").length
    const send = async (command: string, more = {}) => {
      const known = await notes(), prompt = `DO shell ${JSON.stringify({ command, background: true, ...more })}`
      await t.quiet("POST", `/api/session/${id}/prompt`, { text: `DO subagent ${JSON.stringify({ agent: "general", description: command, prompt })}` })
      const kid = await t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}&order=desc&limit=5`)).find((s: any) => s.title === command))
      await t.server.until("its answer", async () => (await t.messages(kid.id)).some((m) => m.type === "idle")); await t.idle(id)
      return { kid: kid.id, told: () => t.server.until("the report", async () => (await notes()) > known).then(() => t.idle(id)) }
    }
    const jobs = (session: string) => t.call("GET", `/api/experimental/job?sessionID=${session}`)
    const work = await send("sleep 2; echo built")
    await t.step("it is not over while its command runs", async () => { await jobs(id); t.note("told", await notes()) })
    await t.step("then it reports once, with all it said", async () => { await work.told(); await t.history(id); await jobs(id) })
    await t.step("nobody waits for one that stays", async () => { const { kid, told } = await send("sleep 300", { persistent: true }); await told(); await jobs(id); await jobs(kid) })
    await t.step("cancel one that waits", async () => { const { kid, told } = await send("sleep 301"); await t.call("POST", `/api/experimental/job/${kid}/cancel`); await told(); await jobs(id); await jobs(kid) })
    await t.step("stop one that waits", async () => { const { kid, told } = await send("sleep 302"); await t.call("POST", `/api/session/${kid}/interrupt`); await told(); await jobs(id); await jobs(kid) })
    await t.step("what it waits for is cancelled", async () => {
      const { kid, told } = await send("sleep 303"); const [job] = await t.quiet("GET", `/api/experimental/job?sessionID=${kid}`)
      await t.call("POST", `/api/experimental/job/${job.id}/cancel?quiet=true`); await told(); await t.history(kid)
    })
  }, allow),

  scenario("commands of the app", async (t) => {
    let id = ""
    await t.step("start one", async () => {
      id = (await t.call("POST", t.at("/api/shell"), { command: "echo from-app; sleep 300" })).body.data.id
      await t.server.until("its output", async () => JSON.stringify((await t.server.fetch("GET", t.at(`/api/shell/${id}/output`))).body).includes("from-app"))
    })
    await t.step("look at it", async () => {
      await t.call("GET", t.at("/api/shell")); await t.call("GET", t.at(`/api/shell/${id}`))
      const { cursor } = (await t.call("GET", t.at(`/api/shell/${id}/output`))).body
      await t.call("GET", t.at(`/api/shell/${id}/output?cursor=${cursor ?? 0}`))
    })
    await t.step("remove it", async () => { await t.call("DELETE", t.at(`/api/shell/${id}`)); await t.call("GET", t.at(`/api/shell/${id}`)); await t.call("GET", t.at("/api/shell")) })
    await t.step("one that ends by itself", async () => {
      const own = (await t.call("POST", t.at("/api/shell"), { command: "exit 7" })).body.data.id
      await t.server.until("it to end", () => t.server.events.some((e) => e.type === "shell.exited" && e.data?.id === own))
      await t.call("GET", t.at(`/api/shell/${own}`)); await t.call("GET", t.at("/api/shell"))
    })
  }),
]
