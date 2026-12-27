import { scenario, type Context } from "../lib/scenario"

const shell = (command: string, extra: object = {}) => `DO shell ${JSON.stringify({ command, ...extra })}`
const files = (t: Context, ...names: string[]) => t.note("files", Object.fromEntries(names.map((n) => [n, t.read(n) ?? null])))

export default [
  scenario("permission", async (t) => {
    const id = await t.session("permission")
    await t.step("a command asks", async () => {
      await t.say(id, shell("echo from-shell | tee out.txt"))
      const p = await t.permission(id)
      await t.call("GET", `/api/session/${id}/permission`)
      await t.call("GET", `/api/session/${id}/permission/${p.id}`)
    })
    await t.step("allowed once", async () => { await t.answer(id, await t.permission(id), "once"); await t.idle(id); files(t, "out.txt") })
    await t.step("answered twice", async () => {
      await t.say(id, shell("printf again"))
      const p = await t.permission(id)
      await t.answer(id, p, "once"); await t.idle(id)
      await t.answer(id, p, "once")
    })
    await t.step("refused with a reason", async () => { await t.say(id, shell("echo no > no.txt")); await t.answer(id, await t.permission(id), "reject", "not now"); await t.idle(id); files(t, "no.txt") })
    await t.step("refused without a reason", async () => { await t.say(id, shell("echo no > no.txt")); await t.answer(id, await t.permission(id), "reject"); await t.idle(id); files(t, "no.txt") })
    await t.step("a command that fails", async () => { await t.say(id, shell("echo oops >&2; exit 5")); await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("a command that says too much", async () => { await t.say(id, shell("seq 1 40000")); await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("history", () => t.history(id))
  }),

  scenario("two requests at once", async (t) => {
    // Both calls run at the same time, so which one asks first is chance. The result is recorded and not the order.
    const both = `DO both ${JSON.stringify({ command: "printf one > 1.txt" })} ${JSON.stringify({ command: "touch 2.txt" })}`
    const id = (await t.quiet("POST", "/api/session", { title: "both", model: { providerID: "fake", id: "fake" }, location: { directory: t.project } })).id
    const waiting = async (): Promise<any[]> => (await t.server.until("two requests", async () => { const l: any[] = await t.quiet("GET", `/api/session/${id}/permission`); return l.length === 2 && l })).sort((a, b) => (a.resources[0] < b.resources[0] ? -1 : 1))
    const answer = async (p: any, decision: string, message?: string) => { await t.quiet("POST", `/api/session/${id}/permission/${p.id}/reply`, { decision, message }) }
    const result = async () => {
      await t.idle(id)
      const step = (await t.messages(id)).findLast((m) => m.type === "assistant" && m.content.some((c: any) => c.type === "tool"))
      t.note("calls", step.content.map((c: any) => ({ input: c.state.input, status: c.state.status, error: c.state.error }))); files(t, "1.txt", "2.txt")
    }
    await t.quiet("POST", `/api/session/${id}/prompt`, { text: both })
    const [first] = await waiting(); await answer(first, "reject", "no"); await t.idle(id); await t.quietEvents()
    t.begin(); await result(); t.end("refusing one refuses the other", false)
    await t.quiet("POST", `/api/session/${id}/prompt`, { text: both })
    for (const p of await waiting()) { await answer(p, "once"); await t.quietEvents() }
    t.begin(); await result(); t.end("each one is answered", false)
  }, undefined, false),

  scenario("always allow", async (t) => {
    const id = await t.session("always")
    await t.step("allowed for good", async () => { await t.say(id, shell("printf one")); await t.answer(id, await t.permission(id), "always"); await t.idle(id) })
    await t.step("not asked again, in another session too", async () => {
      const other = await t.session("always two")
      for (const s of [id, other]) { await t.say(s, shell("printf two")); await t.idle(s) }
    })
    let rules: any[] = []
    await t.step("a second rule", async () => { await t.say(id, shell("date +%Y")); await t.answer(id, await t.permission(id), "always"); await t.idle(id); rules = (await t.call("GET", t.at("/api/permission/saved"))).body.data })
    await t.step("change it", async () => {
      const a = rules.find((r) => r.resource.startsWith("printf")), b = rules.find((r) => r !== a)
      await t.call("PATCH", `/api/permission/saved/${a.id}`, { resource: "printf two" })
      await t.call("PATCH", `/api/permission/saved/${a.id}`, { resource: b.resource })
      await t.call("PATCH", `/api/permission/saved/psv_${"0".repeat(12)}${"a".repeat(14)}`, { resource: "x" })
    })
    await t.step("the narrower rule decides", async () => {
      await t.say(id, shell("printf two")); await t.idle(id)
      await t.say(id, shell("printf three")); await t.answer(id, await t.permission(id), "reject", "no"); await t.idle(id)
    })
    await t.step("remove both", async () => { for (const r of rules) await t.call("DELETE", `/api/permission/saved/${r.id}`); await t.call("GET", t.at("/api/permission/saved")) })
    await t.step("asked again", async () => { await t.say(id, shell("printf two")); await t.answer(id, await t.permission(id), "reject", "no"); await t.idle(id) })
  }),

  scenario("rules in the settings", async (t) => {
    const id = await t.session("rules")
    await t.step("allowed", async () => { await t.say(id, shell("echo fine")); await t.idle(id) })
    await t.step("denied", async () => { await t.say(id, shell("rm -f a.txt")); await t.idle(id); files(t, "a.txt") })
    await t.step("denied inside a chain", async () => { await t.say(id, shell("echo fine && rm -f a.txt")); await t.idle(id); files(t, "a.txt") })
    await t.step("everything else asks", async () => { await t.say(id, shell("touch b.txt")); await t.answer(id, await t.permission(id), "once"); await t.idle(id) })
    await t.step("reading outside the project asks", async () => {
      await t.say(id, 'DO read {"path":"/etc/shells"}'); await t.answer(id, await t.permission(id), "reject", "stay inside"); await t.idle(id)
    })
    await t.step("a denied tool is not offered", async () => { await t.say(id, 'DO write {"path":"b.txt","content":"x"}'); await t.idle(id) })
  }, () => ({ permissions: [
    { action: "shell", resource: "*", effect: "ask" }, { action: "shell", resource: "echo *", effect: "allow" }, { action: "shell", resource: "rm *", effect: "deny" },
    { action: "edit", resource: "*", effect: "deny" }, { action: "external_directory", resource: "*", effect: "ask" },
  ] })),
]
