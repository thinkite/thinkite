// Settings, environment variables and the interface.
import fs from "node:fs"
import { sleep } from "../lib/server"
import { allow, env, fates, guide, look, type Probe, row, seen, settings, sh } from "./help"

export const probes: Record<string, Probe> = {
  "names with a slash in the address": {
    prepare: (s) => {
      fs.mkdirSync(`${s.project}/.${s.app}/agents/team`, { recursive: true })
      fs.writeFileSync(`${s.project}/.${s.app}/agents/team/reader.md`, "---\ndescription: reads\n---\nRead.")
    },
    run: async (t) => {
      const ids = (await t.quiet("GET", t.at("/api/agent"))).map((a: any) => a.id)
      return {
        listed: ids.includes("team/reader"),
        status: (await t.server.fetch("GET", t.at("/api/agent/team%2Freader"))).status,
        plain: (await t.server.fetch("GET", t.at("/api/agent/buil%64"))).status,
      }
    },
  },
  "opencode.ai as origin": {
    run: async (t) =>
      Object.fromEntries(
        await Promise.all(["https://opencode.ai", "https://app.opencode.ai", "https://evil.com"].map(async (origin) => {
          const r = await fetch(t.server.base + "/api/info", { headers: { ...t.server.headers, origin } })
          return [origin, [r.status, r.headers.get("access-control-allow-origin")]]
        })),
      ),
  },
  "agents and ~": {
    config: () => ({
      default_agent: "plan",
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "shell",
        resource: "~/scripts/*",
        effect: "deny",
      }],
      agents: { explore: { disabled: true } },
    }),
    prepare: (s) =>
      fs.writeFileSync(
        `${s.project}/${s.app}.json`,
        JSON.stringify({ agents: { explore: { disabled: false, description: "again" } } }),
      ),
    run: async (t) => {
      const a = await t.quiet("GET", t.at("/api/agent"))
      return {
        first: a[0].id,
        exploreBack: a.some((x: any) => x.id === "explore"),
        ...(await fates(t, ["~/scripts/run.sh"])),
      }
    },
  },
  "dismissing a form with a message": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session()
      await t.say(
        id,
        `DO question ${
          JSON.stringify({
            questions: [{
              question: "Q?",
              header: "H",
              options: [{ label: "a", description: "a" }, { label: "b", description: "b" }],
            }],
          })
        }`,
      )
      let f: any
      for (let i = 0; i < 100 && !f; i++) {
        ;[f] = await t.quiet("GET", `/api/session/${id}/form`)
        await sleep(25)
      }
      const r = await t.server.fetch("DELETE", `/api/session/${id}/form/${f?.id}?message=NOT-NOW`)
      await t.idle(id)
      return [
        r.status,
        (await t.messages(id)).flatMap((m) => m.content ?? []).filter((c: any) => c.type === "tool").map((c: any) =>
          c.state.error ?? c.state.content
        ),
        t.server.events.filter((e) => e.type.startsWith("form.")).map((e) => [e.type, e.data?.message]),
      ]
    },
  },
  "no variables": { prepare: guide, run: settings },
  "project settings off": {
    prepare: (s) => {
      guide(s)
      env(s, { DISABLE_PROJECT_CONFIG: "1" })
    },
    run: settings,
  },
  "claude off": {
    prepare: (s) => {
      guide(s)
      env(s, { DISABLE_CLAUDE_CODE: "true" })
    },
    run: settings,
  },
  "claude skills off, prompt off": {
    prepare: (s) => {
      guide(s)
      env(s, { DISABLE_CLAUDE_CODE_SKILLS: "1", DISABLE_CLAUDE_CODE_PROMPT: "0" })
    },
    run: settings,
  },
  "file and content": {
    prepare: (s) => {
      guide(s)
      env(s, {
        CONFIG: `${s.root}/more.json`,
        CONFIG_CONTENT: JSON.stringify({
          default_agent: "plan",
          agents: { fromtext: { description: "t" }, mine: { description: "text" } },
        }),
      })
    },
    run: async (t) => ({
      ...(await settings(t)),
      config: (await t.quiet("GET", t.at("/api/config"))).map((e: any) => [e.type, e.path?.replace(t.server.root, "")]),
    }),
  },
  "own folder for the project": {
    prepare: guide,
    run: async (t) => {
      const project = look(t, (db) => row(db, "select id from project where id<>'global'").map((r) => r.id))[0]
      const dir = `${t.server.home}/config/project/${project}`
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(`${dir}/${t.server.app}.json`, JSON.stringify({ agents: { overlay: { description: "o" } } }))
      const has = async () => {
        await t.server.kill("SIGTERM")
        await t.server.start()
        return (await t.quiet("GET", t.at("/api/agent"))).some((a: any) => a.id === "overlay")
      }
      const off = await has()
      env(t.server, { FLAGS: "project_overlay" })
      return { off, on: await has() }
    },
  },
  "import": {
    config: () => allow,
    run: async (t) => {
      const id = await t.session("My title", { metadata: { a: 1 } })
      await t.say(id, sh("echo hi"))
      await t.idle(id)
      await t.say(id, "two")
      await t.idle(id)
      await t.server.fetch("POST", `/api/session/${id}/compact`, {})
      await sleep(500)
      await t.idle(id)
      const data = (await t.server.fetch("GET", `/api/experimental/session/${id}/export`)).body.data
      const send = async (d: any) => {
        const r = await t.server.fetch("POST", "/api/experimental/session/import", d)
        return [
          r.status,
          r.body?.message?.replaceAll?.(id, "<id>").slice(0, 120) ?? Object.keys(r.body?.data ?? {}).sort(),
        ]
      }
      const taken = await send(data)
      const other = await send({ ...data, info: { ...data.info, id: "ses_other000000000000000000000" } })
      await t.server.fetch("DELETE", `/api/session/${id}`)
      const orphan = await send({ ...data, info: { ...data.info, parentID: "ses_nobody" } })
      const twice = await send({ ...data, messages: [...data.messages, data.messages[0]] })
      const noInfo = await send({ messages: [] })
      const bad = (await send({ ...data, messages: [{ type: "nonsense" }] }))[0]
      const back = await send({ ...data, location: data.info.location })
      const again = (await t.server.fetch("GET", `/api/experimental/session/${id}/export`)).body.data
      const stable = (d: any) => JSON.stringify({ ...d, info: { ...d.info, time: { ...d.info.time, updated: 0 } } })
      const after = await seen(t, id, "go on")
      const strange = Object.keys(data.info).filter((k) =>
        JSON.stringify(data.info[k]) !== JSON.stringify(again.info[k])
      )
      return {
        taken,
        other,
        orphan,
        twice,
        noInfo,
        bad,
        back,
        same: JSON.stringify(data.messages) === JSON.stringify(again.messages),
        strange,
        continues: after.messages.map((m) => m.role),
      }
    },
  },
}
