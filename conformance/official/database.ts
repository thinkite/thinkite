// Rows that something else has left in the database.
import { edit, type Probe, row } from "./help"

export const probes: Record<string, Probe> = {
  "reverts without files": {
    run: async (t) => {
      const id = await t.session("a")
      await t.say(id, "hi")
      await t.idle(id)
      const messageID = (await t.messages(id))[0].id
      await edit(t, (db) => db.query("update session_v2 set revert=? where id=?").run(JSON.stringify({ messageID }), id))
      return {
        withoutFiles: (await t.server.fetch("GET", `/api/session/${id}`)).status,
        list: (await t.server.fetch("GET", "/api/session")).status,
      }
    },
  },
  "tools left open": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "hi")
      await t.idle(id)
      const now = Date.now()
      await edit(t, (db) => {
        let seq = row(db, "select max(seq) n from session_message where session_id=?", id)[0].n
        const put = (n: string, type: string, data: object) => {
          db.query("insert into session_message values (?,?,?,?,?,?,?)").run(
            `msg_${"f".repeat(11)}${n}${"a".repeat(14)}`,
            id,
            type,
            ++seq,
            now,
            now,
            JSON.stringify({ ...data, ...("content" in data && { content: [] }) }),
          )
          ;(data as any).content?.forEach((part: any, i: number) =>
            db.query("insert into session_part values (?,?,?,?,?,?,?,?)").run(
              `msg_${"f".repeat(11)}${n}${"a".repeat(14)}`,
              id,
              i,
              part.type,
              part.type === "tool" ? part.id : null,
              now,
              now,
              JSON.stringify(part),
            )
          )
        }
        const tool = (call: string, name: string, metadata?: object) => ({
          type: "tool",
          id: call,
          name,
          state: { status: "running", input: {}, metadata: metadata ?? {} },
          time: { created: now },
        })
        const base = {
          agent: "build",
          model: { id: "fake", providerID: "fake" },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }
        put("1", "assistant", { time: { created: now }, ...base, content: [tool("old", "shell")] })
        put("2", "compaction", { time: { created: now }, status: "completed", reason: "auto", summary: "SUMMARY" })
        put("3", "assistant", { time: { created: now, completed: now }, ...base, content: [tool("done", "shell")] })
        put("4", "assistant", {
          time: { created: now },
          ...base,
          native: { a: 1 },
          metadata: { b: 2 },
          content: [{ type: "text", text: "INLINE" }, tool("inline", "subagent", { sessionID: "ses_child" })],
        })
        db.query("update event_sequence set seq=? where aggregate_id=?").run(seq + 1, id)
      })
      await t.say(id, "go on")
      await t.idle(id)
      return (await t.messages(id)).filter((m) => m.type === "assistant").map((m) => ({
        native: m.native,
        metadata: m.metadata,
        done: !!m.time.completed,
        error: m.error?.message,
        content: m.content.map((
          c: any,
        ) => [c.type, c.text, c.state?.status, c.state?.error?.message, c.state?.metadata]),
      }))
    },
  },
  "copy of a summary": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "hi")
      await t.idle(id)
      const now = Date.now()
      await edit(t, (db) => {
        let seq = row(db, "select max(seq) n from session_message where session_id=?", id)[0].n
        const put = (n: string, metadata: object) =>
          db.query("insert into session_message values (?,?,?,?,?,?,?)").run(
            `msg_${"f".repeat(11)}${n}${"a".repeat(14)}`,
            id,
            "compaction",
            ++seq,
            now,
            now,
            JSON.stringify({ time: { created: now }, status: "completed", reason: "auto", summary: "S", metadata }),
          )
        put("1", { keepID: "msg_gone", x: 1 })
        put("2", { keepID: `msg_${"f".repeat(11)}1${"a".repeat(14)}` })
        db.query("update event_sequence set seq=? where aggregate_id=?").run(seq + 1, id)
      })
      const f = await t.server.fetch("POST", `/api/session/${id}/fork`, {})
      if (f.status > 299) return f
      const ms = await t.messages(f.body.data.id)
      return ms.filter((m) => m.type === "compaction").map((m) => ({
        ...m.metadata,
        keepID: m.metadata?.keepID === ms[ms.length - 2].id ? "copied" : m.metadata?.keepID,
      }))
    },
  },
  "lost counter": {
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "hi")
      await t.idle(id)
      await edit(t, (db) => db.query("delete from event_sequence where aggregate_id=?").run(id))
      const r = await t.say(id, "more")
      await t.idle(id)
      return (await t.messages(id)).map((m) => m.type)
    },
  },
}
