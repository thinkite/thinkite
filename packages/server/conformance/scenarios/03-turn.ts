import { scenario } from "../lib/scenario"

const ASK = 'DO question {"questions":[{"question":"Which one?","header":"Pick","options":[{"label":"A","description":"first"},{"label":"B","description":"second"}]}]}'
const WAIT = 'DO shell {"command":"printf first"}'

export default [
  scenario("messages while busy", async (t) => {
    const id = await t.session("busy")
    await t.step("a second message joins the turn", async () => {
      await t.say(id, WAIT); const p = await t.permission(id)
      await t.say(id, "second message"); await t.answer(id, p, "once"); await t.idle(id)
    })
    await t.step("a queued message waits for the end", async () => {
      await t.say(id, WAIT); const p = await t.permission(id)
      await t.say(id, "after that", { delivery: "queue" }); await t.answer(id, p, "once"); await t.idle(id)
    })
    let one: any, two: any
    await t.step("two are waiting", async () => {
      await t.say(id, WAIT); await t.permission(id)
      one = await t.say(id, "take this back"); two = await t.say(id, "keep this")
      await t.call("GET", `/api/session/${id}/inbox`)
    })
    await t.step("one is taken back, one is moved", async () => {
      await t.call("DELETE", `/api/session/${id}/inbox/${one.id}`)
      await t.call("DELETE", `/api/session/${id}/inbox/${one.id}`)
      await t.call("PATCH", `/api/session/${id}/inbox/${two.id}`, { delivery: "queue" })
      await t.call("GET", `/api/session/${id}/inbox`)
    })
    await t.step("the turn goes on", async () => { await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("too late to take back or move", async () => {
      await t.call("DELETE", `/api/session/${id}/inbox/${two.id}`)
      await t.call("PATCH", `/api/session/${id}/inbox/${two.id}`, { delivery: "steer" })
      await t.call("GET", `/api/session/${id}/inbox`)
      t.note("the model saw the withdrawn message", t.seen("take this back"))
    })
    await t.step("history", () => t.history(id))
  }),

  scenario("stop", async (t) => {
    const stop = (id: string) => t.call("POST", `/api/session/${id}/interrupt`)
    const id = await t.session("stop")
    await t.step("nothing to stop", () => stop(id))
    await t.step("while a permission waits", async () => {
      await t.say(id, WAIT); const p = await t.permission(id)
      await stop(id); await t.idle(id)
      await t.call("GET", `/api/session/${id}/permission`); await t.answer(id, p, "once")
    })
    await t.step("while a question waits", async () => { await t.say(id, ASK); await t.form(id); await stop(id); await t.idle(id); await t.call("GET", `/api/session/${id}/form`) })
    await t.step("while a command runs", async () => {
      await t.say(id, 'DO shell {"command":"sleep 20; touch late.txt"}'); await t.answer(id, await t.permission(id), "once")
      await t.server.until("the command", () => t.server.events.some((e) => e.type === "shell.created"))
      await t.quietEvents(); await stop(id); await t.idle(id)
    })
    await t.step("with a message waiting", async () => {
      await t.say(id, WAIT); await t.permission(id); await t.say(id, "left behind")
      await stop(id); await t.idle(id); await t.call("GET", `/api/session/${id}/inbox`)
    })
    await t.step("the next message brings it along", async () => { await t.say(id, "next one"); await t.idle(id) })
    await t.step("stop and go on with what waits", async () => {
      await t.say(id, WAIT); await t.permission(id); await t.say(id, "do this instead")
      await t.call("POST", `/api/session/${id}/interrupt?resume=true`); await t.idle(id)
    })
    await t.step("history", () => t.history(id))
  }),

  scenario("read an answer that is not done", async (t) => {
    const id = await t.session("unfinished")
    const look = async (part: string) => {
      const answer = (await t.messages(id)).findLast((m) => m.type === "assistant")
      t.note(part, answer.content); await t.call("GET", `/api/session/${id}/message?limit=1`); await t.call("GET", `/api/session/${id}/message/${answer.id}`)
      await t.call("GET", `/api/session/${id}/context`)
    }
    await t.say(id, "DO half"); await t.server.until("the last word", () => t.server.events.some((e) => e.type === "session.text.delta" && e.data.delta.includes("half2")))
    await t.step("half a text", () => look("text")); await t.quiet("POST", `/api/session/${id}/interrupt`); await t.idle(id)
    await t.step("the text after the stop", () => look("text"))
    await t.say(id, 'DO shell {"command":"sleep 300"}'); await t.quiet("POST", `/api/session/${id}/permission/${(await t.permission(id)).id}/reply`, { decision: "once" })
    await t.server.until("the command", () => t.server.events.some((e) => e.type === "session.tool.progress"))
    await t.step("a command that runs", () => look("tool")); await t.quiet("POST", `/api/session/${id}/interrupt`); await t.idle(id)
    await t.step("the command after the stop", () => look("tool"))
  }),

  scenario("stop while the model answers", async (t) => {
    const id = await t.session("streaming")
    // How many words arrive before the stop is chance, so this scenario records the shape and not the words.
    await t.say(id, "DO slow"); await t.server.until("words", () => t.server.events.some((e) => e.type === "session.text.delta"))
    await t.quiet("POST", `/api/session/${id}/interrupt`); await t.idle(id); await t.quietEvents()
    await t.step("what is left", async () => {
      const [last, before] = (await t.messages(id)).toReversed()
      t.note("kinds", [before, last].map((m) => ({ type: m.type, finish: m.finish, error: m.error, fields: Object.keys(m).sort(), time: Object.keys(m.time).sort() })))
      const text = (await t.messages(id)).find((m) => m.type === "assistant").content[0].text
      t.note("text starts with", text.slice(0, 5))
      t.note("client and history agree", text === t.server.events.filter((e) => e.type === "session.text.delta").map((e) => e.data.delta).join(""))
      t.note("the request was cut off", t.model.asked.at(-1)!.aborted)
      t.note("events after the last word", t.server.events.slice(t.server.events.findLastIndex((e) => e.type === "session.text.delta") + 1).map((e) => e.type))
    })
  }),

  scenario("questions", async (t) => {
    const id = await t.session("question")
    await t.step("answered", async () => {
      await t.say(id, ASK); const f = await t.form(id)
      await t.call("GET", `/api/session/${id}/form`); await t.call("GET", `/api/session/${id}/form/${f.id}`); await t.call("GET", t.at("/api/form"))
      await t.call("POST", `/api/session/${id}/form/${f.id}/reply`, { answer: { [f.fields[0].key]: "A" } }); await t.idle(id)
    })
    await t.step("dismissed", async () => { await t.say(id, ASK); const f = await t.form(id); await t.call("DELETE", `/api/session/${id}/form/${f.id}`); await t.idle(id) })
    await t.step("a form made by the app", async () => {
      const f = (await t.call("POST", `/api/session/${id}/form`, { title: "Name it", fields: [{ key: "name", type: "string", title: "Name", required: true }] })).body.data
      await t.call("POST", `/api/session/${id}/form/${f.id}/reply`, { answer: {} })
      await t.call("POST", `/api/session/${id}/form/${f.id}/reply`, { answer: { name: "Ada" } })
      await t.call("GET", `/api/session/${id}/form/${f.id}`)
      await t.call("POST", `/api/session/${id}/form/${f.id}/reply`, { answer: { name: "Bob" } })
      await t.call("DELETE", `/api/session/${id}/form/${f.id}`)
    })
    await t.step("history", () => t.history(id))
  }),
]
