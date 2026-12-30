// What the short form of the recordings leaves out: the events that the apps live on, what an answer costs, and whose title counts.
import { scenario } from "../lib/scenario"

export default [
  scenario("what the apps hear", async (t) => {
    const id = await t.session("events"), heard = () => t.heard(id)
    await t.step("an answer", async () => { await t.say(id, "hello"); await t.idle(id); await heard() })
    await t.step("a command", async () => { await t.run(id, 'DO shell {"command":"printf hi > new.txt"}'); await heard() })
    await t.step("an answer that fails", async () => { await t.say(id, "DO fail 400"); await t.idle(id); await heard() })
    await t.step("one that is stopped", async () => {
      await t.say(id, "DO hang"); await t.server.until("the question", () => t.seen("DO hang"))
      await t.call("POST", `/api/session/${id}/interrupt`); await t.idle(id); await heard()
    })
    await t.step("a summary", async () => { await t.call("POST", `/api/session/${id}/compact`, {}); await t.idle(id); await heard() })
    await t.step("a new name", async () => { await t.call("PATCH", `/api/session/${id}`, { title: "Another" }); await heard() })
    await t.step("going back", async () => {
      const first = (await t.messages(id)).find((m) => m.type === "user")
      await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: first.id }); await t.call("DELETE", `/api/session/${id}/revert`); await heard()
    })
  }),

  scenario("what an answer costs", async (t) => {
    const id = await t.session("bill")
    const bill = async () => { const last = (await t.messages(id)).findLast((m) => m.type === "assistant"); t.note("bill", [`cost ${last.cost}`, `tokens ${JSON.stringify(last.tokens)}`]) }
    // The price is for a million tokens: 700 new, 300 from the cache, 150 written and 50 thought.
    t.model.usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 300 }, completion_tokens_details: { reasoning_tokens: 50 } }
    await t.step("one answer", async () => { await t.say(id, "hello"); await t.idle(id); await bill() })
    await t.step("all of them", async () => { await t.say(id, "again"); await t.idle(id); const { cost, tokens } = await t.quiet("GET", `/api/session/${id}`); t.note("sum", [`cost ${cost}`, `tokens ${JSON.stringify(tokens)}`]) })
  }, (server) => ({ providers: { fake: { name: "Fake", package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: server.model.url, apiKey: "x" }, models: { fake: { name: "Fake", capabilities: { tools: true }, limit: { context: 40000, output: 8000 }, cost: { input: 10, output: 100, cache: { read: 1, write: 0 } } } } } } })),

  scenario("a title of the user stays", async (t) => {
    const titles = async (what: string, id: string) => t.note(what, (await t.quiet("GET", `/api/session/${id}`)).title)
    const thought = (n: number) => t.server.until("the title", () => t.model.asked.filter((a) => !a.body.tools?.length && a.done).length === n).then(() => t.quietEvents(400))
    await t.step("nobody else has one", async () => { const id = await t.session(undefined, { title: undefined }); await t.say(id, "hello"); await thought(1); await titles("title", id) })
    await t.step("the user was faster", async () => {
      const id = await t.session(undefined, { title: undefined }); await t.say(id, "hello"); await t.idle(id)
      await t.quiet("PATCH", `/api/session/${id}`, { title: "Mine" }); await thought(2); await titles("title", id)
    })
  }),
]
