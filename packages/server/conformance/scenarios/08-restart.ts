import { sleep } from "../lib/server"
import { scenario } from "../lib/scenario"

const ASK = 'DO question {"questions":[{"question":"Which one?","header":"Pick","options":[{"label":"A","description":"first"},{"label":"B","description":"second"}]}]}'
/** Everything is over: no session is busy, twice in a row. */
const calm = async (t: any) => { let n = 0; await t.server.until("all sessions to be idle", async () => { n = Object.keys(await t.quiet("GET", "/api/session/active")).length ? 0 : n + 1; await sleep(100); return n >= 5 }, 30000) }

export default [
  scenario("killed while a command runs", async (t) => {
    const id = await t.session("killed")
    await t.say(id, 'DO shell {"command":"sleep 2; echo survived"}'); await t.answer(id, await t.permission(id), "once")
    await t.server.until("the command", () => t.server.events.some((e) => e.type === "shell.created")); await t.quietEvents()
    await t.server.kill("SIGKILL"); await t.server.start()
    await t.step("the turn goes on by itself", async () => { await calm(t); await t.history(id); await t.call("GET", `/api/session/${id}`) })
    await t.step("and a new message works", async () => { await t.say(id, "hello again"); await t.idle(id) })
  }),

  scenario("closed while the model answers", async (t) => {
    const id = await t.session("closed")
    await t.say(id, "DO hang"); await t.server.until("the request", () => t.model.asked.some((a) => a.last.includes("DO hang")))
    await t.server.kill("SIGTERM"); const asked = t.model.asked.length
    await t.server.start()
    await t.step("the turn is taken up again", async () => { await t.server.until("a new request", () => t.model.asked.length > asked); t.note("asked again with", t.model.asked.at(-1)!.last); await t.idle(id); await t.call("POST", `/api/session/${id}/interrupt`) })
    await t.step("history", () => t.history(id))
  }),

  scenario("killed while things wait", async (t) => {
    const asking = await t.session("asking"), question = await t.session("question"), queue = await t.session("queue"), rewound = await t.session("rewound"), idle = await t.session("idle")
    for (const id of [rewound, idle]) { await t.say(id, "one"); await t.idle(id) }
    await t.say(asking, 'DO shell {"command":"printf x"}'); const p = await t.permission(asking)
    await t.say(question, ASK); await t.form(question)
    await t.say(queue, 'DO shell {"command":"printf q"}'); await t.permission(queue); await t.say(queue, "written before the crash")
    await t.call("POST", `/api/session/${rewound}/revert/stage`, { messageID: (await t.messages(rewound))[0].id })
    const shell = (await t.call("POST", t.at("/api/shell"), { command: "sleep 300" })).body.data.id
    await t.quietEvents(); await t.server.kill("SIGKILL"); await t.server.start(); await calm(t)
    await t.step("the request for permission is gone", async () => { await t.call("GET", `/api/session/${asking}/permission`); await t.answer(asking, p, "once"); await t.history(asking) })
    await t.step("the question is gone", async () => { await t.call("GET", `/api/session/${question}/form`); await t.history(question) })
    await t.step("the waiting message was delivered", async () => { await t.call("GET", `/api/session/${queue}/inbox`); await t.history(queue) })
    await t.step("the rewind is still there", async () => { await t.call("GET", `/api/session/${rewound}`); await t.call("DELETE", `/api/session/${rewound}/revert`) })
    await t.step("the idle session was left alone", () => t.history(idle))
    await t.step("the app's command is gone", async () => { await t.call("GET", t.at(`/api/shell/${shell}`)); await t.call("GET", t.at("/api/shell")) })
  }),

  scenario("killed with work in the background", async (t) => {
    const id = await t.session("background")
    await t.run(id, 'DO shell {"command":"sleep 300","background":true}')
    await t.say(id, 'DO subagent {"agent":"general","description":"Slow","prompt":"DO shell {\\"command\\":\\"printf child\\"}"}')
    const kid = await t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}&order=desc&limit=5`))[0])
    await t.permission(kid.id); await t.idle(id); await t.quietEvents(); await t.server.kill("SIGKILL"); await t.server.start(); await calm(t)
    await t.step("both are settled", async () => { await t.history(id); await t.history(kid.id); await t.call("GET", `/api/experimental/job?sessionID=${id}`) })
  }),

  scenario("killed while a subagent waits", async (t) => {
    const id = await t.session("parent"), prompt = 'DO shell {"command":"sleep 300","background":true}'
    await t.say(id, `DO subagent ${JSON.stringify({ agent: "general", description: "Wait", prompt })}`)
    const kid = await t.server.until("the subagent", async () => (await t.quiet("GET", `/api/session?parentID=${id}&order=desc&limit=5`))[0])
    await t.server.until("its answer", async () => (await t.messages(kid.id)).some((m: any) => m.type === "idle"))
    await t.idle(id); await t.quietEvents(); await t.server.kill("SIGKILL"); await t.server.start(); await calm(t)
    await t.step("it goes on and reports", async () => { await t.history(id); await t.history(kid.id); await t.call("GET", `/api/experimental/job?sessionID=${id}`) })
  }, () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })),
]
