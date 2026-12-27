// What a second reading of the code has found: two things at once, and data that is not quite right.
import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { Context } from "../lib/scenario"
import { remoteMcp } from "../lib/mcp"
import { Server, sleep } from "../lib/server"
import { allow, edit, fates, hash, inbox, look, PNG, type Probe, row, sh } from "./help"

let remote: ReturnType<typeof remoteMcp>
type Body = { messages: any[]; tools?: any[] }
/** Answers the requests of the conversation itself with `answer`, as long as it gives one. */
const instead = (
  s: Server,
  answer: (n: number, body: Body) => Response | undefined | Promise<Response | undefined>,
) => {
  const model = s.model as any
  const real = model.answer.bind(model)
  model.count = 0
  model.answer = async (request: Request) => {
    const body = await request.clone().json() as Body
    return (body.tools?.length ? await answer(++model.count, body) : undefined) ?? real(request)
  }
}
const count = (t: Context) => (t.model as any).count as number
const sse = (...pieces: (object | string)[]) =>
  new Response(pieces.map((p) => `data: ${typeof p === "string" ? p : JSON.stringify(p)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
const chunk = (delta: object, finish: string | null = null) => ({
  id: "x",
  object: "chat.completion.chunk",
  created: 1,
  model: "fake",
  choices: [{ index: 0, delta, finish_reason: finish }],
})
/** Tool calls, each as ID, name and arguments. */
const tools = (calls: [string, string, object][]) =>
  sse(
    chunk({
      role: "assistant",
      content: null,
      tool_calls: calls.map(([id, name, args], index) => ({
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      })),
    }),
    chunk({}, "tool_calls"),
    "[DONE]",
  )
/** The ID of the subagent, as soon as it has work. */
const handed = async (t: Context, id: string): Promise<string> => {
  for (let i = 0; i < 9000; i++) {
    const found = t.server.events.find((e) => e.type === "experimental.job.updated" && e.data.info.sessionID === id)
    if (found) return found.data.info.id
    await sleep(1)
  }
  throw new Error("the subagent never got any work")
}
const story = async (t: Context, id: string) =>
  (await t.messages(id)).map((
    m,
  ) => [
    m.type,
    m.finish,
    m.error?.type,
    m.retry && "retry",
    m.time.completed ? "closed" : "open",
    m.content?.map((c: any) => c.text ?? c.type).join(),
  ])
const told = (t: Context, type: string) => t.server.events.filter((e) => e.type === type).length
const TOO_LONG = {
  error: {
    message: "This model's maximum context length is 4096 tokens.",
    type: "invalid_request_error",
    code: "context_length_exceeded",
  },
}

/** Where a file is kept that belongs to messages. */
const blobFile = (t: Context, name: string) =>
  path.join(
    t.server.home,
    "data",
    t.server.target.prefix === "OPENCODE" ? "opencode" : "oc-slim",
    "blobs",
    name.slice(0, 2),
    name,
  )
/** The usual model, with something else about it. */
const own = (s: Server, change: object) => ({
  fake: {
    name: "Fake",
    package: "aisdk:@ai-sdk/openai-compatible",
    settings: { baseURL: s.model.url, apiKey: "x" },
    models: {
      fake: { name: "Fake", capabilities: { tools: true }, limit: { context: 200000, output: 32000 }, ...change },
    },
  },
})
const other = (s: Server, kind: string) => ({
  providers: {
    mine: {
      package: `@opencode/ai/providers/${kind}`,
      settings: { baseURL: s.model.url, apiKey: "x", transport: "http" },
      models: { m: { name: "M", capabilities: { tools: true }, limit: { context: 200000, output: 32000 } } },
    },
  },
})
const events = (...list: { type: string }[]) =>
  new Response(list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
/** The third answer begins, and then the provider finds the request too long. */
const late = (kind: string, begin: any, say: (text: string) => any[], fail: any): Probe => ({
  config: (s) => {
    let n = 0
    const asked: string[] = ((s as any).asked = [])
    ;(s.model as any).answer = async (request: Request) => {
      const body = await request.json() as any
      const text = JSON.stringify(body)
      const kind = text.includes("<template>") ? "summary" : body.tools?.length ? "turn" : "title"
      asked.push(kind)
      if (kind === "turn" && ++n === 3) return events(begin, fail)
      return events(begin, ...say(kind === "summary" ? "## Goal\nnone" : `words ${n}`))
    }
    return other(s, kind)
  },
  run: async (t) => {
    const id = await t.session("s", { model: { providerID: "mine", id: "m" } })
    for (const w of ["one", "two", "three"]) {
      await t.say(id, w)
      await t.idle(id)
    }
    return { asked: (t.server as any).asked, story: await story(t, id) }
  },
})
const response = (status: string, more: object = {}) => ({
  id: "r",
  object: "response",
  created_at: 1,
  model: "m",
  status,
  output: [],
  usage: null,
  ...more,
})

export const probes: Record<string, Probe> = {
  "patterns of a case in zsh": {
    config: () => ({
      shell: "/bin/zsh",
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "shell",
        resource: "rm *",
        effect: "deny",
      }],
    }),
    run: (t) =>
      fates(t, [
        "case x in a(.)) echo ok ;; esac",
        "case x in a(N)) echo ok ;; esac",
        "case x in (a|b)) echo ok ;; esac",
        "case x in (a) echo ok ;; esac",
        "echo *(N)",
      ]),
  },
  "too long, told after the answer began": {
    config: (s) => {
      instead(s, (n) => n === 3 ? sse(chunk({ role: "assistant" }), TOO_LONG) : undefined)
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      for (const w of ["one", "two", "three"]) {
        await t.say(id, w)
        await t.idle(id)
      }
      await sleep(500)
      await t.idle(id)
      return { asked: count(t), story: await story(t, id) }
    },
  },
  "too many pictures, told after the answer began": {
    config: (s) => {
      instead(
        s,
        (_, body) =>
          JSON.stringify(body.messages).split("data:image/").length - 1 > 2
            ? sse(chunk({ role: "assistant" }), {
              error: {
                message: "At most 2 image(s) may be provided in one request.",
                type: "invalid_request_error",
                code: 400,
              },
            })
            : undefined,
      )
      return { providers: own(s, { capabilities: { tools: true, input: ["text", "image"] } }) }
    },
    run: async (t) => {
      const id = await t.session()
      for (let i = 0; i < 4; i++) {
        await t.say(id, `p${i}`, { files: [{ uri: `data:image/png;base64,${PNG}`, name: `p${i}.png` }] })
        await t.idle(id)
      }
      return { asked: count(t), story: await story(t, id) }
    },
  },
  "too long, told by Claude after the answer began": late(
    "anthropic",
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        content: [],
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    (
      text,
    ) => [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ],
    {
      type: "error",
      error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" },
    },
  ),
  "too long, told by GPT after the answer began": late(
    "openai",
    { type: "response.created", sequence_number: 0, response: response("in_progress") },
    (
      text,
    ) => [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "i", type: "message", role: "assistant", status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        item_id: "i",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
      { type: "response.output_text.delta", item_id: "i", output_index: 0, content_index: 0, delta: text },
      { type: "response.output_text.done", item_id: "i", output_index: 0, content_index: 0, text },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "i",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: response("completed", { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
      },
    ],
    {
      type: "response.failed",
      response: response("failed", {
        error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." },
      }),
    },
  ),
  "an unknown end without a word": {
    config: (s) => {
      instead(s, () => sse(chunk({ role: "assistant" }), chunk({}, "weird"), "[DONE]"))
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(4000)
      const r = { asked: count(t), busy: await t.active(id), story: (await story(t, id)).slice(0, 3) }
      await t.server.fetch("POST", `/api/session/${id}/interrupt`, {})
      return r
    },
  },
  "cut off without a word": {
    config: (s) => {
      instead(s, (n) => n <= 2 ? sse(...(n === 1 ? [chunk({ role: "assistant" })] : [])) : undefined)
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(8000)
      await t.idle(id)
      return { asked: count(t), story: await story(t, id) }
    },
  },
  "a new answer after one that was cut off": {
    config: (s) => {
      instead(s, (n) => n === 1 ? sse(chunk({ role: "assistant", content: "half" })) : undefined)
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(1000)
      const waiting = await story(t, id)
      await sleep(3000)
      await t.idle(id)
      return { waiting, after: await story(t, id) }
    },
  },
  "stopped by the user before a new answer": {
    config: (s) => {
      instead(s, (n) => n === 1 ? sse(chunk({ role: "assistant", content: "half" })) : undefined)
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(1000)
      const before = told(t, "session.step.failed")
      await t.server.fetch("POST", `/api/session/${id}/interrupt`, {})
      await sleep(500)
      return { failed: [before, told(t, "session.step.failed")], story: await story(t, id) }
    },
  },
  "the server stops before a new answer": {
    config: (s) => {
      instead(s, (n) => n === 1 ? sse(chunk({ role: "assistant", content: "half" })) : undefined)
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(1000)
      await edit(t, () => {})
      await sleep(1500)
      await t.idle(id)
      return story(t, id)
    },
  },
  "stopped while a tool server starts": {
    config: () => ({ mcp: { servers: { slow: { type: "local", command: ["/bin/sh", "-c", "sleep 4"] } } } }),
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(1200)
      const asked = t.model.asked.length
      await t.server.fetch("POST", `/api/session/${id}/interrupt`, {})
      await sleep(5000)
      return { asked, waiting: await inbox(t, id), story: await story(t, id) }
    },
  },
  "a message that waits while old work fails": {
    config: (s) => {
      instead(s, async (n) => {
        if (n === 1) return undefined
        if (n > 2) return undefined
        await sleep(1500)
        return Response.json({ error: { message: "no", type: "test" } }, { status: 400 })
      })
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO hang")
      await sleep(400)
      await t.server.kill("SIGKILL")
      await t.server.start()
      await sleep(700)
      await t.say(id, "second", { delivery: "queue" })
      await sleep(3500)
      return { asked: count(t), waiting: await inbox(t, id), busy: await t.active(id), story: await story(t, id) }
    },
  },
  "a message that waited before old work fails": {
    config: (s) => {
      instead(
        s,
        (n) => n === 2 ? Response.json({ error: { message: "no", type: "test" } }, { status: 400 }) : undefined,
      )
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO hang")
      await sleep(400)
      await t.say(id, "second", { delivery: "queue" })
      await t.server.kill("SIGKILL")
      await t.server.start()
      await sleep(3000)
      return { asked: count(t), waiting: await inbox(t, id), busy: await t.active(id), story: await story(t, id) }
    },
  },
  "import what does not fit": {
    run: async (t) => {
      const id = await t.session("x")
      await t.say(id, "hi")
      await t.idle(id)
      const data = (await t.server.fetch("GET", `/api/experimental/session/${id}/export`)).body.data
      await t.server.fetch("DELETE", `/api/session/${id}`)
      const user = data.messages.find((m: any) => m.type === "user"),
        answer = data.messages.find((m: any) => m.type === "assistant"),
        idle = data.messages.find((m: any) => m.type === "idle")
      const without = (m: any, ...keys: string[]) =>
        Object.fromEntries(Object.entries(m).filter(([k]) => !keys.includes(k)))
      const time = { created: 1 }
      const tries: Record<string, any> = {
        "as it was": user,
        "user without text": without(user, "text"),
        "user with a number": { ...user, text: 1 },
        "user without time": without(user, "time"),
        "user with odd files": { ...user, files: [{ a: 1 }] },
        "user with odd metadata": { ...user, metadata: 3 },
        "user with more": { ...user, more: 1 },
        "idle without outcome": without(idle, "outcome"),
        "idle with an odd outcome": { ...idle, outcome: "odd" },
        "answer without content": without(answer, "content"),
        "answer without agent": without(answer, "agent"),
        "open answer without agent": { ...without(answer, "agent"), time },
        "open answer": { ...answer, time },
        "answer with odd content": { ...answer, content: [{ type: "text" }] },
        "answer with an odd tool": {
          ...answer,
          content: [{ type: "tool", id: "c", name: "read", state: { status: "completed" }, time }],
        },
        "answer without model": without(answer, "model"),
        "agent switched": { id: user.id, type: "agent-switched", agent: "build", time },
        "agent switched to nobody": { id: user.id, type: "agent-switched", time },
        "model switched": { id: user.id, type: "model-switched", model: { id: "a", providerID: "b" }, time },
        "model switched to nothing": { id: user.id, type: "model-switched", time },
        "synthetic": { id: user.id, type: "synthetic", text: "t", time },
        "synthetic without text": { id: user.id, type: "synthetic", time },
        "system without text": { id: user.id, type: "system", time },
        "skill without name": { id: user.id, type: "skill", text: "t", time },
        "shell without command": { id: user.id, type: "shell", status: "exited", time: { created: 1, completed: 2 } },
        "summary without status": { id: user.id, type: "compaction", time },
        "failed summary": {
          id: user.id,
          type: "compaction",
          status: "failed",
          reason: "auto",
          error: { type: "a", message: "b" },
          time,
        },
        "running summary without reason": { id: user.id, type: "compaction", status: "running", time },
        "an odd ID": { ...user, id: "x" },
        "text": "hello",
      }
      const out: Record<string, unknown> = {}
      for (const [name, message] of Object.entries(tries)) {
        const r = await t.server.fetch("POST", "/api/experimental/session/import", {
          ...data,
          messages: [message],
          location: data.info.location,
        })
        if (r.status !== 200) {
          out[name] = r.status
          continue
        }
        const back = await t.server.fetch("GET", `/api/session/${id}/message`)
        out[name] = [r.status, back.status, back.body?.data?.length]
        await t.server.fetch("DELETE", `/api/session/${id}`)
      }
      return out
    },
  },
  "instructions from a page that is gone": {
    config: () => ({ instructions: ["http://127.0.0.1:9/rules.md"] }),
    prepare: (s) => {
      fs.mkdirSync(`${s.project}/http:/127.0.0.1:9`, { recursive: true })
      fs.writeFileSync(`${s.project}/http:/127.0.0.1:9/rules.md`, "RULE-FROM-A-FOLDER")
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await t.idle(id)
      return JSON.stringify(t.model.asked[0]!.body).includes("RULE-FROM-A-FOLDER")
    },
  },
  "a file of a message that waited": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "one")
      await t.idle(id)
      const p = await t.say(id, "two", {
        delivery: "queue",
        resume: false,
        files: [{ uri: `data:image/png;base64,${PNG}`, name: "a.png" }],
      })
      await sleep(200)
      const item = (await t.server.fetch("GET", `/api/session/${id}/inbox`)).body.data[0].id
      const file = blobFile(t, hash("a"))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, "abc")
      await edit(t, (db) => {
        const seq = row(db, "select max(seq) n from session_message where session_id=?", id)[0].n
        const payload = JSON.parse(row(db, "select payload from session_inbox where id=?", item)[0].payload)
        const { data: _, ...rest } = payload.files[0]
        payload.files = [{ ...rest, uri: `media:${hash("a")}` }]
        db.query("update session_inbox set payload=? where id=?").run(JSON.stringify(payload), item)
        db.query("insert into blob_v2 (id,session_id,hash,mime,bytes,time_created,time_updated) values (?,?,?,?,?,?,?)")
          .run("blob_1", id, hash("a"), "image/png", 1, 1, 1)
        db.query("insert into blob_ref_v2 values (?,?,?,?)").run(id, item, "blob_1", seq)
      })
      await t.say(id, "three")
      await sleep(500)
      await t.idle(id)
      const left = await inbox(t, id)
      return look(t, (db) => ({
        left,
        messages: row(db, "select type from session_message where session_id=? order by seq", id).map((r) => r.type),
        refs: row(
          db,
          "select r.message_id = ? own, (select m.seq from session_message m where m.id = r.message_id) = r.seq same from blob_ref_v2 r",
          item,
        ),
        blobs: row(db, "select count(*) n from blob_v2")[0].n,
      }))
    },
  },
  "a copy with parts that look alike": {
    run: async (t) => {
      const id = await t.session()
      for (const w of ["one", "two", "three", "four"]) {
        await t.say(id, w)
        await t.idle(id)
      }
      await edit(t, (db) => {
        const answers = row(
          db,
          "select id, seq, data from session_message where session_id=? and type='assistant' order by seq",
          id,
        )
        const [low, high] = [answers[0], answers.at(-1)]
        const tidy = (seq: number) => 1000 + seq
        db.query("update session_message set seq = seq + 1000 where session_id=?").run(id)
        db.query("update session_message set seq = 1 where id=?").run(low.id)
        db.query("update session_message set seq = 11 where id=?").run(high.id)
        const now = Date.now()
        void tidy
        db.query("insert into blob_v2 (id,session_id,hash,mime,bytes,time_created,time_updated) values (?,?,?,?,?,?,?)")
          .run("blob_1", id, hash("a"), "image/png", 1, 1, 1)
        const part = (message: string, ordinal: number, data: object) =>
          db.query(
            "insert or replace into session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) values (?,?,?,?,?,?,?,?)",
          ).run(message, id, ordinal, "text", null, now, now, JSON.stringify(data))
        for (let i = 0; i < 11; i++) part(low.id, i, { type: "text", text: `low ${i}` })
        part(high.id, 0, { type: "text", text: 'see "media:x"' })
      })
      const r = await t.server.fetch("POST", `/api/session/${id}/fork`, {})
      const copy = r.body?.data?.id
      return {
        status: r.status,
        texts: look(
          t,
          (db) =>
            row(db, "select data from session_part where session_id=? order by data", copy).map((r) =>
              JSON.parse(r.data).text
            ),
        ),
      }
    },
  },
  "a rule that changes while the model answers": {
    config: (s) => {
      instead(s, async (_, body) => {
        if (body.messages.at(-1).role === "tool") return undefined
        await sleep(1200)
        return tools([["call_1", "write", { path: "a.txt", content: "x" }]])
      })
      return allow
    },
    run: async (t) => {
      const out: Record<string, unknown> = {}
      for (const effect of ["deny", "ask", "allow"]) {
        const id = await t.session("s")
        await t.say(id, "write it")
        await sleep(500)
        const file = t.file("a.txt")
        fs.rmSync(file, { force: true })
        const changed = await t.server.fetch("PATCH", `/api/session/${id}`, {
          permissions: [{ action: "edit", resource: "*", effect }],
        })
        await sleep(1700)
        const asks = await t.quiet("GET", `/api/session/${id}/permission`)
        for (const p of asks) await t.answer(id, p, "reject")
        await t.idle(id)
        out[effect] = { changed: changed.status, asks: asks.length, written: fs.existsSync(file) }
      }
      return out
    },
  },
  "always, and a rule that changed in between": {
    config: (s) => {
      instead(s, (_, body) => {
        const said = JSON.stringify(body.messages.at(-1))
        const name = /write (\w)/.exec(said)?.[1]
        return name && !said.includes("tool_call_id")
          ? tools([["call_1", "write", { path: `${name}.txt`, content: "x" }]])
          : undefined
      })
      return { permissions: [{ action: "edit", resource: "*", effect: "ask" }] }
    },
    run: async (t) => {
      const [a, b, c] = [await t.session("a"), await t.session("b"), await t.session("c")]
      for (const [id, name] of [[a, "a"], [b, "b"], [c, "c"]]) await t.say(id, `write ${name}`)
      const [p] = [await t.permission(a), await t.permission(b), await t.permission(c)]
      const changed = await t.server.fetch("PATCH", `/api/session/${b}`, {
        permissions: [{ action: "edit", resource: "*", effect: "deny" }],
      })
      await t.answer(a, p, "always")
      await sleep(700)
      const waits = await Promise.all(
        [a, b, c].map(async (id) => (await t.quiet("GET", `/api/session/${id}/permission`)).length),
      )
      return {
        changed: changed.status,
        waits,
        written: ["a", "b", "c"].map((name) => fs.existsSync(t.file(`${name}.txt`))),
      }
    },
  },
  "work for a subagent that is rewound": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session("s")
      await t.say(id, `DO subagent ${JSON.stringify({ agent: "general", description: "d", prompt: "hello" })}`)
      await sleep(1500)
      await t.idle(id)
      const child = (await t.quiet("GET", `/api/session?parentID=${id}`))[0].id
      const first = (await t.messages(child)).find((m) => m.type === "user")
      const staged = await t.server.fetch("POST", `/api/session/${child}/revert/stage`, { messageID: first.id })
      await t.say(
        id,
        `DO subagent ${JSON.stringify({ agent: "general", description: "d", prompt: "again", sessionID: child })}`,
      )
      await sleep(2500)
      const jobs = await t.quiet("GET", `/api/experimental/job?sessionID=${id}`)
      return {
        staged: staged.status,
        jobs: jobs.length,
        child: (await story(t, child)).map((m) => [m[0], m[5]]),
        inbox: await inbox(t, child),
        // When it rests in between depends on how fast the subagent is.
        parent: (await story(t, id)).map((m) => m[0]).filter((kind) => kind !== "idle"),
      }
    },
  },
  "stopped by the user just before the server stops": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session("s")
      await t.say(
        id,
        `DO shell ${JSON.stringify({ command: "trap '' TERM; for i in 1 2 3 4 5 6; do sleep 0.5; done" })}`,
      )
      await sleep(900)
      const stopped = await t.server.fetch("POST", `/api/session/${id}/interrupt`, {})
      await edit(t, () => {})
      await sleep(2000)
      return {
        stopped: stopped.body,
        busy: await t.active(id),
        story: (await story(t, id)).map((m) => [m[0], m[2], m[5]]),
      }
    },
  },
  "two calls with the same ID": {
    config: (s) => {
      const line = { command: "echo x >> ran.txt" }
      instead(s, (n) => n === 1 ? tools([["call_1", "shell", line], ["call_1", "shell", line]]) : undefined)
      return allow
    },
    run: async (t) => {
      const id = await t.session("s")
      await t.say(id, "go")
      await t.idle(id)
      const parts = (await t.messages(id)).flatMap((m) => m.content ?? []).filter((p: any) => p.type === "tool")
      const file = t.file("ran.txt")
      return {
        ran: fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0,
        parts: parts.map((p: any) => [p.state.status, p.state.error?.message]),
        why: (await t.messages(id)).map((m) => m.error?.message),
        story: (await story(t, id)).map((m) => [m[0], m[1], m[2], m[4]]),
      }
    },
  },
  "summaries that were never finished": {
    run: async (t) => {
      const out: Record<string, unknown> = {}
      for (
        const [name, states] of Object.entries({
          covered: ["running", "completed"],
          both: ["running", "running"],
          one: ["running"],
        })
      ) {
        const id = await t.session(name)
        await t.say(id, "one")
        await t.idle(id)
        await edit(t, (db) => {
          let seq = row(db, "select max(seq) n from session_message where session_id=?", id)[0].n + 100
          states.forEach((status, i) =>
            db.query("insert into session_message values (?,?,?,?,?,?,?)").run(
              `msg_${name.padEnd(11, "0").slice(0, 11)}${i}${"a".repeat(14)}`,
              id,
              "compaction",
              ++seq,
              1,
              1,
              JSON.stringify({ status, reason: "auto", summary: "s", time: { created: 1 } }),
            )
          )
          db.query("update event_sequence set seq = ? where aggregate_id = ?").run(seq, id)
        })
        await t.say(id, "two")
        await sleep(300)
        await t.idle(id)
        out[name] = {
          waiting: await inbox(t, id),
          summaries: look(
            t,
            (db) =>
              row(
                db,
                "select data ->> '$.status' s from session_message where session_id=? and type='compaction' order by seq",
                id,
              ).map((r) => r.s),
          ),
          story: (await story(t, id)).map((m) => [m[0], m[2], m[5]]),
        }
      }
      return out
    },
  },
  "a subagent that is called off at once": {
    config: () => allow,
    run: async (t) => {
      const rounds = [0, 0, 0, 1, 1, 2, 3, 5, 8, 12, 20, 40]
      const ends = await Promise.all(rounds.map(async (gap) => {
        const id = await t.session("s")
        await t.say(
          id,
          `DO subagent ${
            JSON.stringify({ agent: "general", description: "d", prompt: 'DO shell {"command":"sleep 8"}' })
          }`,
        )
        const list = `/api/experimental/job?sessionID=${id}`
        const job = { id: await handed(t, id) }
        await sleep(gap)
        const reply = await t.server.fetch("POST", `/api/experimental/job/${job.id}/cancel`)
        await t.idle(id)
        return [reply.status, (await t.quiet("GET", list)).length, await t.active(job.id)]
      }))
      return ends
    },
  },
  "stopped as soon as the server is back": {
    config: () => allow,
    run: async (t) => {
      const ids = await Promise.all(Array.from({ length: 6 }, () => t.session("s")))
      for (const id of ids) await t.say(id, `DO shell {"command":"sleep 9"}`)
      await sleep(900)
      await edit(t, () => {})
      await sleep(100)
      const stops = await Promise.all(ids.map((id) => t.server.fetch("POST", `/api/session/${id}/interrupt`, {})))
      await sleep(1500)
      const asked = t.model.asked.length
      await edit(t, () => {})
      await sleep(2000)
      return {
        stops: stops.map((stop) => stop.status),
        again: t.model.asked.length - asked,
        busy: await Promise.all(ids.map((id) => t.active(id))),
      }
    },
  },
  "a session that is deleted as it hands out work": {
    config: () => allow,
    run: async (t) => {
      const ends = await Promise.all(Array.from({ length: 24 }, async (_, i) => {
        const id = await t.session("s")
        await t.say(
          id,
          `DO subagent ${
            JSON.stringify({ agent: "general", description: "d", prompt: 'DO shell {"command":"sleep 8"}' })
          }`,
        )
        await handed(t, id)
        await sleep(i % 8)
        const reply = await t.server.fetch("DELETE", `/api/session/${id}`)
        return `${reply.status}, then ${(await t.server.fetch("GET", `/api/session/${id}`)).status}`
      }))
      return { ends: [...new Set(ends)], left: (await t.quiet("GET", "/api/session?limit=200")).length }
    },
  },
  "a message right after a stop": {
    run: async (t) =>
      await Promise.all(Array.from({ length: 12 }, async (_, i) => {
        const id = await t.session("s")
        await t.say(id, "one")
        await t.server.until(
          "the answer",
          () => t.server.events.some((e) => e.type === "session.step.ended" && e.data.sessionID === id),
        )
        await sleep(i * 4)
        await t.server.fetch("POST", `/api/session/${id}/interrupt`, {})
        await t.say(id, "two")
        await sleep(500)
        await t.idle(id)
        const last = (await story(t, id)).filter((m) => m[0] === "assistant").at(-1)
        return [last?.[5], await inbox(t, id)]
      })),
  },
  "a refusal while more waits": {
    config: () => ({ permissions: [...allow.permissions, { action: "shell", resource: "*", effect: "ask" }] }),
    run: async (t) => {
      const ask =
        'DO question {"questions":[{"question":"Which?","header":"Pick","options":[{"label":"A","description":"a"}]}]}'
      const shell = 'DO shell {"command":"printf one"}'
      const out: Record<string, unknown> = {}
      const play = async (name: string, first: string, delivery: string, dies: boolean) => {
        const id = await t.session(name)
        if (dies) {
          await t.say(id, "DO slow")
          await t.streaming(id)
        }
        await t.say(id, first)
        if (dies) await t.say(id, "two", { delivery })
        return async () => {
          const isForm = first === ask
          const wanted = await (isForm ? t.form(id) : t.permission(id))
          if (!dies) await t.say(id, "two", { delivery })
          if (isForm) await t.server.fetch("DELETE", `/api/session/${id}/form/${wanted.id}`)
          else await t.answer(id, wanted, "reject")
          await sleep(500)
          await t.idle(id)
          out[name] = {
            waiting: await inbox(t, id),
            story: (await story(t, id)).map((m) => [m[0], m[5]?.slice(0, 20)]),
          }
        }
      }
      const kinds = [["question", ask], ["shell", shell]] as const
      for (const dies of [false, true]) {
        const ends = []
        for (const [kind, first] of kinds) {
          for (const delivery of dies ? ["queue"] : ["steer", "queue"]) {
            ends.push(await play(`${kind}, ${delivery}${dies ? ", after a crash" : ""}`, first, delivery, dies))
          }
        }
        if (dies) {
          await t.server.kill("SIGKILL")
          await t.server.start()
        }
        await Promise.all(ends.map((end) => end()))
      }
      return out
    },
  },
  "a command that does not want to end with the server": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session("s")
      const command = "trap '' TERM; for i in $(seq 40); do echo $i >> ticks.txt; sleep 0.25; done"
      await t.say(id, `DO shell ${JSON.stringify({ command, background: true })}`)
      await t.idle(id)
      await t.server.until("the command", () => fs.existsSync(t.file("ticks.txt")))
      await t.server.kill("SIGTERM")
      const ticks = () => fs.readFileSync(t.file("ticks.txt"), "utf8").length
      await sleep(600)
      const before = ticks()
      await sleep(900)
      const goesOn = ticks() > before
      await t.server.start()
      await sleep(500)
      await t.idle(id)
      return { goesOn, waiting: await inbox(t, id) }
    },
  },
  "logins of a tool server that say little": {
    config: () => ({ mcp: { servers: { remote: { type: "remote", url: (remote = remoteMcp()).url } } } }),
    run: async (t) => {
      const status = async () => (await t.quiet("GET", t.at("/api/mcp")))[0]?.status.status
      const until = (wanted: string) => t.server.until(wanted, async () => (await status()) === wanted)
      await until("needs_auth")
      const one = (await t.quiet("GET", t.at("/api/integration"))).find((i: any) => i.name === "remote")
      const connect = t.at(`/api/integration/${one.id}/connect/oauth`)
      const begun = (await t.server.fetch("POST", connect, { methodID: one.methods[0].id })).body.data
      const url = new URL(begun.url)
      const back = new URL(url.searchParams.get("redirect_uri")!)
      back.searchParams.set("code", "good")
      back.searchParams.set("state", url.searchParams.get("state")!)
      await fetch(back)
      await until("connected")
      const kept = new Database(t.server.database, { readonly: true })
      const whole = (kept.query("select value from credential").get() as any).value as string
      kept.close()
      const out: Record<string, unknown> = {}
      const play = async (name: string, change: (login: any) => void) => {
        const login = JSON.parse(whole)
        change(login)
        await edit(t, (db) => void db.query("update credential set value = ?").run(JSON.stringify(login)))
        const settled = async () => ["connected", "needs_auth", "failed"].includes(await status())
        await t.server.until("an answer", settled, 8000).catch(() => {})
        out[name] = await status()
      }
      const silent = (login: any) => {
        login.expires = 0
        login.refresh = ""
      }
      await play("no lifetime", silent)
      await play("no issuer", (login) => delete login.metadata.issuer)
      await play("no lifetime and no issuer", (login) => {
        silent(login)
        delete login.metadata.issuer
      })
      await play("nothing about the login server", (login) => {
        delete login.metadata.issuer
        delete login.metadata.discovery
      })
      await play("no metadata", (login) => delete login.metadata)
      remote.stop()
      return out
    },
  },
}
