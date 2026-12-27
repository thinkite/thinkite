// What the model gets to see, and what tools may do.
import fs from "node:fs"
import path from "node:path"
import { sleep } from "../lib/server"
import { edit, fates, last, models, PNG, type Probe, seen, settings, sh } from "./help"

/** The tools as opencode has them. `server` is only ours, and with it `shell` does not speak of dev servers. */
const shared = (tools: any[]): any[] => {
  const rest = tools.filter((x) => (x.function ?? x).name !== "server")
  return rest.length === tools.length ? tools : JSON.parse(
    JSON.stringify(rest).replaceAll("(useful for long-running builds)", "(useful for dev servers and long-running builds)"),
  )
}

export const probes: Record<string, Probe> = {
  "rules of the shell (sh)": {
    config: () => ({
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "shell",
        resource: "rm *",
        effect: "deny",
      }],
    }),
    run: (t) =>
      fates(t, [
        "rm victim.txt",
        "builtin alias a='rm victim.txt'; a",
        "command alias a='rm victim.txt'",
        "compgen -C 'rm victim.txt'",
        "x='$(rm victim.txt)'; echo $((x))",
        "x='a[$(rm victim.txt)]'; echo $((x))",
        "set -k; echo hi",
        "eval 'rm victim.txt'",
        "echo hi",
      ]),
  },
  "rules of the shell (zsh)": {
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
        "x='$(rm victim.txt)'; echo ${(e)x}",
        "setopt promptsubst; x='$(rm victim.txt)'; print -P $x",
        "builtin alias a='rm victim.txt'; eval a",
        "x='a[$(rm victim.txt)]'; echo $((x))",
      ]),
  },
  "cd out of the project": {
    config: () => ({
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "external_directory",
        resource: "*",
        effect: "ask",
      }],
    }),
    run: (t) =>
      fates(t, [
        "cd /etc && ls",
        "command -p cd /etc && ls hosts",
        "builtin -- cd /etc && ls hosts",
        "cd ~root && pwd",
        "echo hi",
      ]),
  },
  "tools and prompts by model": {
    config: (s) => ({ providers: models(s) }),
    run: async (t) => {
      const out: any = {}
      for (
        const [providerID, id] of [["fake", "fake"], ["fake", "gpt-5.1"], ["fake", "claude-sonnet-4-5"], [
          "fake",
          "kimi-k2",
        ], ["openai", "gpt-5.1"]]
      ) {
        const s = await t.session("m", { model: { providerID, id } })
        await t.say(s, "hello")
        await t.idle(s)
        const { messages, tools, ...rest } = t.model.asked.filter((a) => a.session === s && a.body.tools?.length).at(
          -1,
        )!.body as any
        const system = messages.filter((m: any) => m.role === "system").map((
          m: any,
        ) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n")
        out[`${providerID}/${id}`] = {
          tools: tools.map((x: any) => x.function.name).filter((n: string) => /patch|edit|write/.test(n)).join(),
          system: [
            Bun.hash(system.replaceAll(t.server.root, "").split("## Tools")[0].split("## Namespaces")[0]).toString(36)
              .slice(0, 5),
            system.slice(0, 60),
          ],
          defs: Bun.hash(JSON.stringify(shared(tools))).toString(36).slice(0, 5),
          names: shared(tools).map((x: any) => x.function.name).join(),
          rest: Object.keys(rest).join(),
          max_tokens: rest.max_tokens,
          verbosity: rest.verbosity ?? rest.text,
        }
      }
      return out
    },
  },
  "patches": {
    config: (s) => ({
      providers: models(s),
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "edit",
        resource: "ask*",
        effect: "ask",
      }, { action: "edit", resource: "secret*", effect: "deny" }],
    }),
    run: async (t) => {
      const out: any = {}, id0 = t.server.project, file = (n: string) => t.file(n)
      const wrap = (p: string) => `*** Begin Patch\n${p}\n*** End Patch`
      const cases: Record<string, string> = {
        all: wrap(
          "*** Add File: new/n.txt\n+one\n+\n*** Update File: a.txt\n@@ two\n-  three\n+  3\n   four\n*** Update File: b.txt\n*** Move to: moved/b2.txt\n-b\n+B\n*** Delete File: c.txt",
        ),
        twice: wrap("*** Update File: a.txt\n-one\n+1\n*** Update File: a.txt\n-1\n+uno\n*** Update File: a.txt\n+end"),
        recase: wrap("*** Update File: b.txt\n*** Move to: B.txt\n-b\n+BB"),
        addDelete: wrap("*** Add File: t.txt\n+x\n*** Delete File: t.txt\n*** Delete File: t.txt"),
        bom: wrap("*** Update File: bom.txt\n-x\n+y"),
        utf: wrap("*** Update File: bin.dat\n-x\n+y"),
        dir: wrap("*** Update File: dir\n-x\n+y"),
        missing: wrap("*** Update File: none.txt\n-x\n+y"),
        missingDelete: wrap("*** Delete File: none.txt"),
        noLines: wrap("*** Update File: a.txt\n-zzz\n+y"),
        noContext: wrap("*** Update File: a.txt\n@@ zzz\n-one"),
        blank: wrap("*** Update File: b.txt\n-\n-\n+y"),
        empty: "",
        none: wrap("").replace("\n\n", "\n"),
        noStart: "hello",
        noEnd: "*** Begin Patch\n*** Delete File: a",
        header: wrap("*** Remove File: a"),
        badAdd: wrap("*** Add File: q\n+a\nb"),
        badDelete: wrap("*** Delete File: q\nb"),
        emptyUpdate: wrap("*** Update File: a.txt"),
        badLine: wrap("*** Update File: a.txt\n@@\nfoo"),
        badMove: wrap("*** Update File: a.txt\n*** Move to:\n-one"),
        eof: wrap("*** Update File: a.txt\n-four\n+4\n*** End of File\nfoo"),
        twoMarks: wrap("*** Update File: a.txt\n@@ a\n@@ b\n-one"),
        heredoc: "cat <<'EOF'\n" + wrap("*** Update File: a.txt\n-one\n+1") + "\nEOF",
        crlf: wrap("*** Update File: a.txt\n-one\n+1").replaceAll("\n", "\r\n"),
        typographic: wrap('*** Update File: q.txt\n-say "hi" - ok\n+bye'),
        denied: wrap("*** Add File: secret.txt\n+x"),
        asked: wrap("*** Add File: ask1.txt\n+x\n*** Update File: a.txt\n-one\n+1"),
        outside: wrap("*** Add File: /private/tmp/oc-patch-probe.txt\n+x"),
        partly: wrap("*** Add File: ok.txt\n+x\n*** Add File: a.txt/x\n+x"),
      }
      for (const [name, patchText] of Object.entries(cases)) {
        for (const f of fs.readdirSync(id0)) {
          if (/\.(txt|dat)$|^(new|moved|dir)$/.test(f)) {
            fs.rmSync(file(f), { recursive: true })
          }
        }
        fs.writeFileSync(file("a.txt"), "one\n  two\n  three\n  four\n")
        fs.writeFileSync(file("b.txt"), "a\nb")
        fs.writeFileSync(file("c.txt"), "gone\n")
        fs.writeFileSync(file("bom.txt"), "\ufeffx\n")
        fs.writeFileSync(file("bin.dat"), new Uint8Array([120, 10, 255]))
        fs.mkdirSync(file("dir"))
        fs.writeFileSync(file("q.txt"), "say “hi” — ok\n")
        const id = await t.session("s", { model: { providerID: "fake", id: "gpt-5.1" } })
        await t.say(id, `DO patch ${JSON.stringify({ patchText })}`)
        let asks: any
        for (let i = 0; i < 200; i++) {
          const [p] = await t.quiet("GET", `/api/session/${id}/permission`)
          if (p) {
            asks = { action: p.action, resources: p.resources, save: p.save, metadata: p.metadata }
            await t.answer(id, p, "once")
            break
          }
          if (
            (await last(t, id))?.finish === "stop" ||
            (await last(t, id))?.time?.completed && (await t.messages(id)).length > 3
          ) break
          await sleep(25)
        }
        await t.idle(id)
        const c = (await t.messages(id)).flatMap((m) => m.content ?? []).find((c: any) => c.type === "tool"),
          files: any = {}
        const walk = (d: string) => {
          for (const e of fs.readdirSync(file(d), { withFileTypes: true })) {
            const p = d ? `${d}/${e.name}` : e.name
            if (/^\.|opencode/.test(e.name)) continue
            if (e.isDirectory()) walk(p)
            else files[p] = fs.readFileSync(file(p), "latin1")
          }
        }
        walk("")
        out[name] = JSON.parse(
          JSON.stringify({ asks, state: c?.state, files }).replaceAll(id0, "<P>").replaceAll("/private<P>", "<P>"),
        )
        delete out[name].state?.time
      }
      if (fs.existsSync("/private/tmp/oc-patch-probe.txt")) fs.rmSync("/private/tmp/oc-patch-probe.txt")
      return out
    },
  },
  "long error of a tool, tool_output setting": {
    config: () => ({ tool_output: { max_lines: 5 }, permissions: [{ action: "*", resource: "*", effect: "allow" }] }),
    run: async (t) => {
      const id = await t.session()
      await t.say(id, sh("seq 1 100"))
      await t.idle(id)
      const asked = t.model.asked.at(-1)!.last
      return {
        linesSeenByModel: t.model.asked.filter((a) => a.last.startsWith("tool")).map((a) =>
          a.last.split("\n").length > 50 ? "all" : "cut"
        ),
      }
    },
  },
  "instructions with a pattern": {
    config: () => ({ instructions: ["docs/*.md", "PLAIN.md"] }),
    prepare: (s) => {
      fs.mkdirSync(`${s.project}/docs`)
      fs.writeFileSync(`${s.project}/docs/a.md`, "RULE-FROM-GLOB")
      fs.writeFileSync(`${s.project}/PLAIN.md`, "RULE-PLAIN")
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, "hi")
      await t.idle(id)
      const all = JSON.stringify(t.model.asked.map((a) => a.body))
      return { glob: all.includes("RULE-FROM-GLOB"), plain: all.includes("RULE-PLAIN") }
    },
  },
  "long error of a tool server / webfetch": {
    config: () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] }),
    run: async (t) => {
      const id = await t.session()
      await t.say(id, `DO read ${JSON.stringify({ path: "x".repeat(200) + "/" + "y".repeat(200000) })}`)
      await t.idle(id)
      const tool = t.model.asked.filter((a) => a.last.startsWith("tool")).map((a) => a.last.length)
      return { charactersSeenByModel: tool.map((n) => (n > 100000 ? "more than 100000" : "cut")) }
    },
  },
  "output limit for openai": {
    config: (s) => ({
      providers: {
        openai: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: s.model.url, apiKey: "x" },
          models: {
            "gpt-5.1": { name: "GPT", capabilities: { tools: true }, limit: { context: 200000, output: 32000 } },
          },
        },
        fake: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: s.model.url, apiKey: "x" },
          models: {
            "gpt-5.1": { name: "GPT", capabilities: { tools: true }, limit: { context: 200000, output: 32000 } },
          },
        },
      },
    }),
    run: async (t) => {
      const out: any = {}
      for (const providerID of ["openai", "fake"]) {
        const s = await t.session("m", { model: { providerID, id: "gpt-5.1" } })
        await t.say(s, "hello")
        await t.idle(s)
        const { messages, tools, ...rest } = t.model.asked.filter((a) => a.session === s && a.body.tools?.length).at(
          -1,
        )!.body as any
        out[providerID] = {
          ...rest,
          prompt_cache_key: undefined,
          user: undefined,
          systems: messages.filter((m: any) => m.role === "system").length,
        }
      }
      return out
    },
  },
  "a file name that is nearly right": {
    config: () => ({
      permissions: [{ action: "*", resource: "*", effect: "allow" }, {
        action: "external_directory",
        resource: "*",
        effect: "ask",
      }],
    }),
    prepare: (s) => {
      fs.mkdirSync(`${s.root}/outside`)
      fs.writeFileSync(`${s.root}/outside/it’s here.txt`, "FOUND")
    },
    run: async (t) => {
      const id = await t.session()
      await t.say(id, `DO read ${JSON.stringify({ path: `${t.server.root}/outside/it's here.txt` })}`)
      let asks = 0
      for (let i = 0; i < 200; i++) {
        const [p] = await t.quiet("GET", `/api/session/${id}/permission`)
        if (p) {
          asks++
          await t.answer(id, p, "once")
        } else if (!(await t.active(id))) break
        await sleep(25)
      }
      return { asks, found: JSON.stringify(t.model.asked.map((a) => a.body)).includes("FOUND") }
    },
  },
  "the same picture twice": {
    config: (s) => ({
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
    }),
    run: async (t) => {
      const id = await t.session()
      const f = (name: string, text?: string) => ({
        uri: `data:image/png;base64,${PNG}`,
        name,
        ...(text ? { mention: { text, start: 0, end: text.length } } : {}),
      })
      const r = await t.server.fetch("POST", `/api/session/${id}/prompt`, {
        text: "[Image 1] [Image 1] @a",
        files: [f("a.png", "[Image 1]"), f("a.png", "[Image 1]"), f("a.png", "@a"), f("b.png"), f("b.png")],
      })
      await sleep(300)
      await t.idle(id)
      const one = await t.session()
      await t.server.fetch("POST", `/api/session/${one}/prompt`, {
        text: "x",
        files: [f("a.png", "[Image 1]"), f("a.png", "[Image 1]"), f("b.png")],
      })
      await sleep(300)
      await t.idle(one)
      return [
        r.status,
        ...[id, one].map((id) =>
          (t.model.asked.filter((a) => a.session === id && a.body.tools?.length).at(-1)!.body.messages.at(-1)!
            .content as any[]).map((p: any) => p.text ?? p.type)
        ),
      ]
    },
  },
  "pages and patterns": {
    config: (s) => {
      const page = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (r) => r.url.endsWith("gone.md") ? new Response("GONE", { status: 404 }) : new Response("RULE-FROM-WEB"),
      })
      ;(s as any).page = page
      const u = `http://127.0.0.1:${page.port}`
      return {
        instructions: [
          `${u}/a.md`,
          `${u}/gone.md`,
          "up*.md",
          "docs/**/*.md",
          `${s.root}/abs/*.md`,
          `${s.root}/no/such/**/*.md`,
          "~/home*.md",
          "AGENTS.md",
        ],
      }
    },
    prepare: (s) => {
      for (
        const [f, c] of Object.entries({
          "project/up1.md": "UP1",
          "project/docs/x/y.md": "Y",
          "project/docs/z.md": "Z",
          "project/docs/.h.md": "H",
          "abs/b.md": "B",
          "home/home1.md": "HOME",
          "project/AGENTS.md": "AGENTS",
        })
      ) {
        fs.mkdirSync(path.dirname(`${s.root}/${f}`), { recursive: true })
        fs.writeFileSync(`${s.root}/${f}`, c)
      }
    },
    run: async (t) => {
      const id = await t.session()
      const body = JSON.stringify((await seen(t, id, "hi")).messages[0])
      ;(t.server as any).page.stop(true)
      return body.match(/Instructions from: [^\\]+\\n[^\\]*/g)?.map((x) =>
        x.replaceAll(t.server.root, "").replace(/127.0.0.1:\d+/, "web")
      )
    },
  },
  "GPT through the real package": {
    config: (s) => {
      const bodies: any[] = ((s as any).bodies = [])
      ;(s.model as any).answer = async (r: Request) => {
        bodies.push(await r.json().catch((e) => ({ broken: String(e), encoding: r.headers.get("content-encoding") })))
        return Response.json({ error: { message: "no", type: "invalid_request_error" } }, { status: 400 })
      }
      return {
        providers: {
          openai: {
            package: "@opencode/ai/providers/openai",
            settings: { transport: "http", baseURL: s.model.url, apiKey: "x" },
            models: {
              "gpt-5.1": {
                name: "GPT",
                capabilities: { tools: true, freeform: ["lark", "regex"] },
                limit: { context: 200000, output: 32000 },
              },
              "gpt-4.1": { name: "GPT4", capabilities: { tools: true }, limit: { context: 200000, output: 32000 } },
            },
          },
        },
      }
    },
    run: async (t) => {
      const bodies = (t.server as any).bodies as any[]
      const out: any = {}
      for (const id of ["gpt-5.1", "gpt-4.1"]) {
        const s = await t.session("m", { model: { providerID: "openai", id } })
        bodies.length = 0
        await t.say(s, "hello")
        for (let i = 0; i < 60 && !bodies.some((b) => b.tools?.length); i++) await sleep(50)
        const b = bodies.find((b) => b.tools?.length)
        if (!b) {
          out[id] = [(await last(t, s))?.error, bodies]
          continue
        }
        const { input, tools, instructions, prompt_cache_key, ...rest } = b
        out[id] = {
          ...rest,
          tools: tools && shared(tools).map((x: any) => `${x.type}:${x.name}`),
          input: input?.map((i: any) => i.role),
          freeform: tools?.filter((x: any) => x.type === "custom").map((x: any) =>
            x.format?.type + ":" + x.format?.syntax
          ),
        }
      }
      return out
    },
  },
  "thoughts without a signature are refused": {
    config: (s) => {
      const seen: any[] = ((s as any).seen = [])
      ;(s.model as any).answer = async (request: Request) => {
        const body = await request.json() as any
        if (!body.tools?.length) return Response.json({ error: { message: "no" } }, { status: 400 })
        const parts = body.messages.map((m: any) =>
          typeof m.content === "string"
            ? m.content
            : m.content.map((p: any) => p.type + (p.type === "thinking" ? `(${p.signature})` : ""))
        )
        seen.push(parts)
        if (JSON.stringify(parts).includes("thinking()")) {
          const message = "messages.1.content.0: Invalid `signature` in `thinking` block"
          return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 })
        }
        const events = [
          {
            type: "message_start",
            message: {
              id: "m",
              type: "message",
              role: "assistant",
              content: [],
              model: "c",
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hello" } },
          { type: "content_block_stop", index: 1 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
          { type: "message_stop" },
        ]
        const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
        return new Response(text, { headers: { "content-type": "text/event-stream" } })
      }
      const model = { name: "C", capabilities: { tools: true }, limit: { context: 200000, output: 32000 } }
      const settings = { baseURL: s.model.url, apiKey: "x" }
      return { providers: { mine: { package: "@opencode/ai/providers/anthropic", settings, models: { c: model } } } }
    },
    run: async (t) => {
      const id = await t.session("s", { model: { providerID: "mine", id: "c" } })
      for (const text of ["one", "two", "three"]) {
        await t.say(id, text)
        await t.idle(id)
      }
      return { seen: (t.server as any).seen, messages: (await t.messages(id)).map((m) => [m.type, m.error?.message]) }
    },
  },
}
