// What waits, what is tried again, and what is taken back.
import { Database } from "bun:sqlite"
import { sleep } from "../lib/server"
import { allow, inbox, last, models, PNG, type Probe, seen, settings } from "./help"

export const probes: Record<string, Probe> = {
  "synthetic while a revert is staged": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "one")
      await t.idle(id)
      await t.say(id, "two")
      await t.idle(id)
      const users = (await t.messages(id)).filter((m) => m.type === "user")
      await t.call("POST", `/api/session/${id}/revert/stage`, { messageID: users[1].id })
      const r = await t.call("POST", `/api/session/${id}/synthetic`, { text: "a note" })
      await sleep(1200)
      const s = await t.quiet("GET", `/api/session/${id}`)
      const db = new Database(t.server.database, { readonly: true })
      const rows = db.query("select count(*) n from session_message where session_id=? and type='user'").get(id) as any
      db.close()
      return { status: r.status, revertStillThere: !!s.revert, userMessagesStored: rows.n }
    },
  },
  "tool call cut off by length, for ever?": {
    run: async (t) => {
      const id = await t.session()
      t.model.cutting = true
      await t.say(id, "write")
      await sleep(5000)
      const n = t.model.asked.length, active = await t.active(id)
      t.model.cutting = false
      if (active) await t.call("POST", `/api/session/${id}/interrupt`, {})
      return { requestsIn5s: n > 10 ? "more than 10" : n, stillWorking: active }
    },
  },
  "queued message after a failed turn": {
    run: async (t) => {
      const id = await t.session()
      let open!: () => void
      t.model.gate = new Promise((r) => (open = r))
      await t.say(id, "DO fail 400")
      await sleep(500)
      await t.say(id, "second", { delivery: "queue" })
      await t.say(id, "third", { delivery: "queue" })
      open()
      t.model.gate = undefined
      await sleep(3500)
      return { waiting: await inbox(t, id), answered: JSON.stringify(await t.messages(id)).match(/You said: \w+/g) }
    },
  },
  "queue -> steer in an idle session": {
    run: async (t) => {
      const id = await t.session()
      const p = await t.say(id, "wake up", { delivery: "queue", resume: false })
      await sleep(300)
      const list = (await t.server.fetch("GET", `/api/session/${id}/inbox`)).body.data
      const r = await t.call("PATCH", `/api/session/${id}/inbox/${list[0]?.id}`, { delivery: "steer" })
      await sleep(2000)
      return {
        status: r.status,
        waiting: await inbox(t, id),
        answered: JSON.stringify(await t.messages(id)).includes("You said"),
      }
    },
  },
  "interrupt with resume, only queued messages": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO slow")
      await sleep(700)
      await t.say(id, "queued", { delivery: "queue" })
      const r = await t.call("POST", `/api/session/${id}/interrupt`, { resume: true })
      const q = await t.server.fetch("POST", `/api/session/${id}/interrupt?resume=true`)
      await sleep(2000)
      return {
        status: [r.status, q.status],
        waiting: await inbox(t, id),
        answered: JSON.stringify(await t.messages(id)).includes("You said: queued"),
      }
    },
  },
  "compact twice while busy": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "one")
      await t.idle(id)
      await t.say(id, "DO later x")
      await sleep(200)
      const a = await t.call("POST", `/api/session/${id}/compact`, {}),
        b = await t.call("POST", `/api/session/${id}/compact`, {})
      await t.idle(id)
      await sleep(500)
      return {
        status: [a.status, b.status],
        summaries: (await t.messages(id)).filter((m) => m.type === "compaction").length,
      }
    },
  },
  "idle, two put aside, first fails": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO fail 400", { resume: false })
      await t.say(id, "second", { delivery: "queue", resume: false })
      await t.say(id, "third", { delivery: "queue", resume: false })
      await sleep(300)
      await t.server.fetch("POST", `/api/session/${id}/resume`)
      await sleep(300)
      if ((await inbox(t, id)) === 3) await t.say(id, "wake", { delivery: "queue" })
      await sleep(3500)
      return { waiting: await inbox(t, id), answered: JSON.stringify(await t.messages(id)).match(/You said: \w+/g) }
    },
  },
  "stop between two steps": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO slow")
      while (!t.model.asked.length) await sleep(50)
      await sleep(500)
      const w = await t.say(id, "steered")
      await t.call("POST", `/api/session/${id}/interrupt`, {})
      await t.idle(id)
      await sleep(300)
      return {
        waiting: await inbox(t, id),
        kinds: (await t.messages(id)).map((m) => m.type + (m.error ? "!" : "")).join(),
      }
    },
  },
  "stop the server while waiting to retry": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "DO fail 503")
      await sleep(1500)
      await t.server.kill("SIGTERM")
      const db = new Database(t.server.database)
      const rows = db.query("select data from session_message where session_id=? and type='assistant'").all(id) as any[]
      db.close()
      return rows.map((r) => {
        const d = JSON.parse(r.data)
        return { error: d.error?.message, retry: !!d.retry, completed: !!d.time.completed }
      })
    },
  },
  "background work after a summary": {
    config: () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] }),
    run: async (t) => {
      const id = await t.session()
      await t.say(id, `DO shell ${JSON.stringify({ command: "sleep 20", background: true })}`)
      await t.idle(id)
      await t.say(id, "ok")
      await t.idle(id)
      await t.call("POST", `/api/session/${id}/compact`, {})
      await sleep(800)
      await t.idle(id)
      await t.say(id, "after")
      await t.idle(id)
      const all = JSON.stringify(t.model.asked.filter((a) => a.body.tools?.length).at(-1)!.body.messages)
      return {
        modelKnowsWhatRuns: all.includes("<background-work"),
        summaries: (await t.messages(id)).filter((m) => m.type === "compaction").length,
      }
    },
  },
  "answer cut off in the middle": {
    config: (s) => {
      const real = (s.model as any).answer.bind(s.model)
      let n = 0
      ;(s.model as any).answer = async (request: Request) => {
        const copy = request.clone()
        const body = await copy.json() as any
        if (body.tools?.length && JSON.stringify(body.messages.at(-1)).includes("CUT") && n++ < 1) {
          s.model.asked.push({
            session: request.headers.get("x-opencode-session-id") ?? request.headers.get("x-session-id") ?? "",
            body,
            last: "user: CUT",
            aborted: false,
            done: true,
          })
          return new Response(
            `data: ${
              JSON.stringify({
                id: "x",
                object: "chat.completion.chunk",
                created: 1,
                model: "fake",
                choices: [{ index: 0, delta: { role: "assistant", content: "half a" }, finish_reason: null }],
              })
            }\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return real(request)
      }
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "CUT")
      await sleep(5000)
      await t.idle(id)
      return (await t.messages(id)).filter((m) => m.type !== "idle").map((
        m,
      ) => [m.type, m.finish, m.error?.type, m.error?.message, m.content?.map((c: any) => c.text)])
    },
  },
  "an unknown end": {
    config: (s) => {
      const real = (s.model as any).answer.bind(s.model)
      let n = 0
      ;(s.model as any).answer = async (request: Request) => {
        const body = await request.clone().json() as any
        if (body.tools?.length && n++ < 1) {
          return new Response(
            `data: ${
              JSON.stringify({
                id: "x",
                object: "chat.completion.chunk",
                created: 1,
                model: "fake",
                choices: [{ index: 0, delta: { role: "assistant", content: "odd" }, finish_reason: "weird" }],
              })
            }\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return real(request)
      }
      return {}
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "x")
      await sleep(4000)
      await t.idle(id)
      return (await t.messages(id)).map((
        m,
      ) => [m.type, m.finish, m.error?.type, m.error?.message, m.content?.map((c: any) => c.text)])
    },
  },
  "too many bytes": {
    config: (s) => {
      const real = (s.model as any).answer.bind(s.model)
      ;(s.model as any).answer = async (request: Request) => {
        const body = await request.clone().json() as any
        const images = JSON.stringify(body.messages).split("data:image/").length - 1
        if (body.tools?.length) {
          s.model.asked.push({
            session: request.headers.get("x-opencode-session-id") ?? request.headers.get("x-session-id") ?? "",
            body,
            last: `SEEN ${images}`,
            aborted: false,
            done: true,
          })
        }
        if (body.tools?.length && images > 1) {
          return Response.json({ error: { message: "Request too large", type: "request_too_large" } }, { status: 413 })
        }
        return real(request)
      }
      return {
        providers: {
          fake: {
            name: "Fake",
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL: s.model.url, apiKey: "x" },
            models: {
              fake: {
                name: "F",
                capabilities: { tools: true, input: ["text", "image"] },
                limit: { context: 200000, output: 32000 },
              },
            },
          },
        },
      }
    },
    run: async (t) => {
      const id = await t.session()
      const files = [1, 2, 3, 4].map((n) => ({ uri: `data:image/png;base64,${PNG}`, name: `p${n}.png` }))
      await t.server.fetch("POST", `/api/session/${id}/prompt`, { text: "look", files })
      await sleep(1500)
      await t.idle(id)
      await t.say(id, "again")
      await t.idle(id)
      return {
        seen: t.model.asked.filter((a) => a.last.startsWith("SEEN")).map((a) => a.last),
        types: (await t.messages(id)).map((m) => [m.type, m.error?.message]),
      }
    },
  },
  "too many images": {
    config: (s) => {
      const real = (s.model as any).answer.bind(s.model)
      ;(s.model as any).answer = async (request: Request) => {
        const body = await request.clone().json() as any
        const images = JSON.stringify(body.messages).split("data:image/").length - 1
        if (body.tools?.length && images > 2) {
          s.model.asked.push({
            session: request.headers.get("x-opencode-session-id") ?? request.headers.get("x-session-id") ?? "",
            body,
            last: `REFUSED ${images}`,
            aborted: false,
            done: true,
          })
          return Response.json({
            error: {
              message: `Too many images: maximum allowed is 2`,
              type: "invalid_request_error",
              code: "too_many_images",
            },
          }, { status: 400 })
        }
        return real(request)
      }
      return {
        providers: {
          fake: {
            name: "Fake",
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL: s.model.url, apiKey: "x" },
            models: {
              fake: {
                name: "F",
                capabilities: { tools: true, input: ["text", "image"] },
                limit: { context: 200000, output: 32000 },
              },
            },
          },
        },
      }
    },
    run: async (t) => {
      const id = await t.session()
      const files = [1, 2, 3, 4].map((n) => ({ uri: `data:image/png;base64,${PNG}`, name: `p${n}.png` }))
      const r = await t.server.fetch("POST", `/api/session/${id}/prompt`, { text: "look", files })
      await sleep(1500)
      await t.idle(id)
      const shape = () =>
        t.model.asked.filter((a) => a.session === id && a.body.tools?.length).map((a) =>
          (a.body.messages.at(-1)!.content as any[]).map?.((p: any) => p.text ?? p.type)
        )
      return { status: r.status, error: (await last(t, id))?.error?.message, asked: shape() }
    },
  },
  "reverting to an answer": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session()
      await t.say(id, `DO write ${JSON.stringify({ path: "n1.txt", content: "1" })}`)
      await t.idle(id)
      await t.say(id, `DO write ${JSON.stringify({ path: "n2.txt", content: "2" })}`)
      await t.idle(id)
      const answers = (await t.messages(id)).filter((m) => m.type === "assistant")
      const out: any = {}
      for (const [n, m] of answers.entries()) {
        const r = await t.server.fetch("POST", `/api/session/${id}/revert/stage`, { messageID: m.id })
        out[n] = [
          r.status,
          r.body?.message,
          r.body?.data?.files?.map((f: any) => f.file),
          !!t.read("n1.txt"),
          !!t.read("n2.txt"),
        ]
        await t.server.fetch("DELETE", `/api/session/${id}/revert`)
      }
      return out
    },
  },
}
