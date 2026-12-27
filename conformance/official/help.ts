// What the comparisons with the official opencode share.
import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { Context } from "../lib/scenario"
import { Server, sleep } from "../lib/server"

export type Probe = {
  config?: (s: Server) => object
  prepare?: (s: Server) => void
  run: (t: Context) => Promise<unknown>
}

export const sh = (command: string) => `DO shell ${JSON.stringify({ command })}`

export const last = async (t: Context, id: string) =>
  (await t.messages(id)).filter((m) => m.type === "assistant").at(-1)

export const inbox = async (t: Context, id: string) =>
  (await t.server.fetch("GET", `/api/session/${id}/inbox`)).body?.data?.length

export const edit = async (t: Context, change: (db: Database) => void) => {
  await t.server.kill("SIGTERM")
  const db = new Database(t.server.database)
  change(db)
  db.close()
  await t.server.start()
}

/** What happened with a command: asked, refused, or run. */
export async function fate(t: Context, command: string) {
  fs.writeFileSync(t.file("victim.txt"), "x")
  const id = await t.session("s")
  await t.say(id, sh(command))
  for (let i = 0; i < 200; i++) {
    const [p] = await t.quiet("GET", `/api/session/${id}/permission`)
    if (p) {
      await t.answer(id, p, "reject")
      await t.idle(id)
      return `asks ${p.action} ${JSON.stringify(p.resources)}`
    }
    if (!(await t.active(id))) break
    await sleep(25)
  }
  const tool = (await t.messages(id)).flatMap((m) => m.content ?? []).find((c: any) => c.type === "tool")
  return `${tool?.state.status}${tool?.state.error ? ": " + tool.state.error.message.slice(0, 90) : ""}${
    fs.existsSync(t.file("victim.txt")) ? "" : " (FILE DELETED)"
  }`
}

export const fates = async (t: Context, commands: string[]) =>
  Object.fromEntries(
    await (async () => {
      const out: [string, string][] = []
      for (const c of commands) out.push([c, await fate(t, c)])
      return out
    })(),
  )

export const models = (s: Server) => {
  const m = (name: string) => ({ name, capabilities: { tools: true }, limit: { context: 200000, output: 32000 } })
  return {
    fake: {
      name: "Fake",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: s.model.url, apiKey: "x" },
      models: { fake: m("Fake"), "gpt-5.1": m("GPT"), "claude-sonnet-4-5": m("Claude"), "kimi-k2": m("Kimi") },
    },
    openai: {
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: s.model.url, apiKey: "x" },
      models: { "gpt-5.1": m("GPT") },
    },
  }
}

export const allow = { permissions: [{ action: "*", resource: "*", effect: "allow" }] }

export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

export const env = (s: Server, values: Record<string, string>) => {
  const p = s.target.prefix
  ;(s as any).target = {
    ...s.target,
    command: `env ${Object.entries(values).map(([k, v]) => `${p}_${k}='${v}'`).join(" ")} ${
      s.target.command.startsWith("env") ? s.target.command.slice(4) : s.target.command
    }`,
  }
}

export const row = (db: Database, q: string, ...a: any[]) => db.query(q).all(...a) as any[]

export const look = <T>(t: Context, f: (db: Database) => T) => {
  const db = new Database(t.server.database)
  try {
    return f(db)
  } finally {
    db.close()
  }
}

export const seen = async (t: Context, id: string, words: string) => {
  await t.say(id, words)
  await t.idle(id)
  return t.model.asked.filter((a) => a.session === id && a.body.tools?.length).at(-1)!.body
}

export const guide = (s: Server) => {
  fs.mkdirSync(`${s.project}/.${s.app}/agents`, { recursive: true })
  fs.writeFileSync(`${s.project}/.${s.app}/agents/mine.md`, "---\ndescription: reads\n---\nRead.")
  fs.mkdirSync(`${s.project}/.claude/skills/talk`, { recursive: true })
  fs.writeFileSync(`${s.project}/.claude/skills/talk/SKILL.md`, "---\nname: talk\ndescription: talks\n---\nTalk.")
  fs.writeFileSync(`${s.project}/CLAUDE.md`, "RULE-FROM-CLAUDE")
  fs.writeFileSync(
    `${s.root}/more.json`,
    JSON.stringify({ agents: { fromfile: { description: "f" }, mine: { description: "file" } } }),
  )
}

export const settings = async (t: Context) => {
  const a = await t.quiet("GET", t.at("/api/agent")), s = await t.quiet("GET", t.at("/api/skill"))
  const id = await t.session()
  return {
    agents: a.map((x: any) => `${x.id}:${(x.description ?? "").slice(0, 12)}`),
    skills: s.map((x: any) => x.id).filter((id: string) => id !== "browser" && id !== "thinkite"),
    claude: JSON.stringify(await seen(t, id, "hi")).includes("RULE-FROM-CLAUDE"),
  }
}
