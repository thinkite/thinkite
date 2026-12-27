import fs from "node:fs"
import path from "node:path"
import { scenario, type Context as T } from "../lib/scenario"

const allow = () => ({ permissions: [{ action: "*", resource: "*", effect: "allow" }] })

/** Runs a tool and records only what the model is told about it. */
async function tell(t: T, id: string, tool: string, args: Record<string, unknown>) {
  await t.quiet("POST", `/api/session/${id}/prompt`, { text: `DO ${tool} ${JSON.stringify(args)}` })
  await t.idle(id)
  const messages = await t.quiet("GET", `/api/session/${id}/message?order=desc&limit=10`)
  const part = messages.flatMap((m: any) => m.content ?? []).find((p: any) => p.type === "tool")
  const { status, content, error, metadata } = part.state
  t.note(`${tool} ${JSON.stringify(args)}`, { status, content, error, metadata: metadata ?? part.metadata })
}

export default [
  scenario("reading in detail", async (t) => {
    const id = await t.session("read")
    const file = (name: string, content: string | Uint8Array) => { fs.mkdirSync(path.dirname(t.file(name)), { recursive: true }); fs.writeFileSync(t.file(name), content) }
    file("many.txt", Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n")
    file("wide.txt", `short\n${"x".repeat(60000)}\nend\n`)
    file("fat.txt", Array.from({ length: 900 }, (_, i) => `${i} ${"y".repeat(100)}`).join("\n"))
    file("crlf.txt", "\uFEFFone\r\ntwo\r\n")
    file("empty.txt", "")
    file("binary.bin", new Uint8Array([1, 2, 0, 4]))
    file("dot.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"))
    file("src/Main.ts", "main\n"); file("src/helper.ts", "help\n"); file("src/b/x.txt", "x\n"); file("it\u2019s here.txt", "curly\n"); file(".hidden", "h\n")
    t.begin()
    for (const args of [
      { path: "many.txt" }, { path: "many.txt", offset: 2499 }, { path: "many.txt", offset: 10, limit: 2 }, { path: "many.txt", offset: -2 }, { path: "many.txt", offset: 9000, limit: 3 },
      { path: "wide.txt" }, { path: "wide.txt", offset: 2 }, { path: "wide.txt", offset: 3 }, { path: "fat.txt" }, { path: "crlf.txt" }, { path: "crlf.txt", offset: 2 }, { path: "empty.txt" }, { path: "empty.txt", offset: 5 },
      { path: "binary.bin" }, { path: "dot.png" }, { path: "." }, { path: "src", limit: 1 }, { path: "src", offset: 3 }, { path: "src", offset: -1 }, { path: "many.txt", limit: 0 }, { path: "many.txt", offset: 0, limit: 1 },
      { path: "src/main.ts" }, { path: "src/helpr.ts" }, { path: "src/helper.js" }, { path: "it's here.txt" }, { path: "scr/deep/helper.ts" }, { path: "a.txt/x" }, { path: "src/../a.txt" }, { path: "many.txt", offset: "x" }, {},
    ]) await tell(t, id, "read", args)
    t.end("read", false)
  }, allow, false),

  scenario("editing in detail", async (t) => {
    const id = await t.session("edit")
    const steps: [string, string, Record<string, unknown>][] = [
      ["twice", "a\nb\na\n", { oldString: "a", newString: "c" }],
      ["every", "a\nb\na\n", { oldString: "a", newString: "c", replaceAll: true }],
      ["same", "a\n", { oldString: "a", newString: "a" }],
      ["nothing", "a\n", { oldString: "", newString: "a" }],
      ["quotes", "say \u201chi\u201d \u2014 now\n", { oldString: 'say "hi" - now', newString: "bye" }],
      ["spaces", "one  \n\ttwo\t\nthree\n", { oldString: "one\n\ttwo\n", newString: "1\n2\n" }],
      ["crlf", "one\r\ntwo\r\nthree\r\n", { oldString: "one\ntwo", newString: "1\n2\n3" }],
      ["mixed", "one\r\ntwo\nthree\r\nfour\n", { oldString: "one\ntwo\nthree\n", newString: "one\n2\nthree\n" }],
      ["to lf", "one\r\ntwo\r\n", { oldString: "one\r\ntwo", newString: "one\ntwo" }],
      ["mark", "\uFEFFone\ntwo\n", { oldString: "two", newString: "2" }],
      ["applied", "const answer = compute(42)\n", { oldString: "const answer = 1", newString: "const answer = compute(42)" }],
      ["close", "function a() {\n  let x = 1\n  let y = 2\n  return x + y\n}\n", { oldString: "function a() {\n    let x = 1\n    let y = 3\n    return x + y\n}", newString: "z" }],
      ["no end", "one\ntwo", { oldString: "two", newString: "2" }],
      ["all gone", "one\n", { oldString: "one\n", newString: "" }],
      ["far apart", Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n", { oldString: "l2\n", newString: "L2\nnew\n" }],
      ["accent", "caf\u00e9 \u00e9t\u00e9\n", { oldString: "\u00e9t\u00e9", newString: "hiver" }],
    ]
    t.begin()
    for (const [name, content, args] of steps) {
      fs.writeFileSync(t.file("f.txt"), content)
      await tell(t, id, "edit", { path: "f.txt", ...args })
      t.note(name, t.read("f.txt"))
    }
    fs.writeFileSync(t.file("raw.bin"), new Uint8Array([255, 254, 10]))
    await tell(t, id, "edit", { path: "raw.bin", oldString: "a", newString: "b" })
    await tell(t, id, "edit", { path: "none.txt", oldString: "a", newString: "b" })
    await tell(t, id, "edit", { path: ".", oldString: "a", newString: "b" })
    await tell(t, id, "write", { path: "new/deep/file.txt", content: "x\n" })
    await tell(t, id, "write", { path: "new/deep/file.txt", content: "y\n" })
    await tell(t, id, "write", { path: "new", content: "y\n" })
    t.end("edit", false)
  }, allow, false),

  scenario("searching in detail", async (t) => {
    const id = await t.session("search")
    const file = (name: string, content: string) => { fs.mkdirSync(path.dirname(t.file(name)), { recursive: true }); fs.writeFileSync(t.file(name), content) }
    file(".gitignore", "skipped/\n"); file("skipped/one.ts", "needle\n"); file("src/one.ts", "Needle one\nneedle two\n"); file("src/two.js", "needle needle\n"); file("src/deep/three.ts", "a.b\naxb\n"); file(".secret/four.ts", "needle\n")
    file("src/long.txt", `${"a".repeat(3000)}needle${"b".repeat(3000)}needle\n`)
    t.begin()
    for (const args of [
      { pattern: "src/one.ts" }, { pattern: "src/*.{ts,js}" }, { pattern: "*.nothing" }, { pattern: "one.ts", path: "src" }, { pattern: "one.ts", hidden: true }, { pattern: "four.ts" }, { pattern: "four.ts", hidden: true }, { pattern: "*", path: "a.txt" }, { pattern: "*", path: "gone" }, { pattern: "[a" },
    ]) await tell(t, id, "glob", args)
    for (const args of [
      { pattern: "needle two" }, { pattern: "needle one", caseSensitive: false }, { pattern: "a.b", path: "src/deep" }, { pattern: "a.b", literal: true }, { pattern: "needle", include: "*.js" }, { pattern: "needle", path: "src/two.js" }, { pattern: "needle", path: "src/long.txt" }, { pattern: "nowhere" }, { pattern: "" }, { pattern: "x", path: "gone" }, { pattern: "l", path: "src/deep/three.ts", limit: 1 }, { pattern: "x|b", path: "src/deep", limit: 1 },
    ]) await tell(t, id, "grep", args)
    t.end("search", false)
  }, allow, false),

  scenario("commands in detail", async (t) => {
    const id = await t.session("commands")
    fs.mkdirSync(t.file("sub"), { recursive: true })
    t.begin()
    for (const args of [
      { command: "true" }, { command: "exit 3" }, { command: "echo out; echo err >&2; exit 4" }, { command: "pwd", workdir: "sub" }, { command: "pwd", workdir: "gone" }, { command: "pwd", workdir: "a.txt" }, { command: "kill -TERM $$" },
      { command: "seq 1 5000" }, { command: "i=0; while [ $i -lt 3000 ]; do printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; i=$((i+1)); done" }, { command: "echo $AGENT $THINKITE $AI_AGENT" }, { command: "cat" }, { command: "printf 'no newline'" },
    ]) await tell(t, id, "shell", args)
    t.end("shell", false)
  }, allow, false),

  scenario("what a command asks for", async (t) => {
    const id = await t.session("ask")
    t.begin()
    for (const command of ["git status && git push origin main", "cd /usr && ls -la", "eval 'echo hi'", "cd sub", "npm run build -- --watch; FOO=1 make test", "cat a.txt | grep one > out.txt", "for f in *.txt; do wc -l $f; done", "echo $(date)"]) {
      await t.quiet("POST", `/api/session/${id}/prompt`, { text: `DO shell ${JSON.stringify({ command })}` })
      const asked: unknown[] = []
      for (let done = false; !done; ) {
        const list = await t.server.until("a request or the end", async () => {
          const list = await t.quiet("GET", `/api/session/${id}/permission`)
          if (list.length) return list
          return (await t.quiet("GET", "/api/session/active"))[id] ? undefined : "over"
        })
        if (list === "over") { done = true; continue }
        const { action, resources, save, metadata } = list[0]
        asked.push({ action, resources, save, metadata })
        await t.quiet("POST", `/api/session/${id}/permission/${list[0].id}/reply`, { decision: "reject", message: "no" })
      }
      t.note(command, asked)
    }
    t.end("requests", false)
  }, undefined, false),

  scenario("messages in detail", async (t) => {
    const id = await t.session("messages"), other = await t.session("other")
    const url = `/api/session/${id}/prompt`, message = "msg_000000000000aaaaaaaaaaaaaa"
    await t.step("the same message twice", async () => {
      await t.call("POST", url, { id: message, text: "first" })
      await t.idle(id)
      await t.call("POST", url, { id: message, text: "first" })
      await t.call("POST", url, { id: message, text: "changed" })
      await t.call("POST", `/api/session/${other}/prompt`, { id: message, text: "first" })
      await t.idle(id)
    })
    await t.step("a message that waits", async () => {
      await t.call("POST", url, { text: "later", resume: false })
      await t.call("GET", `/api/session/${id}/inbox`)
      await t.call("POST", url, { text: "now" })
      await t.idle(id)
    })
    await t.step("pages", async () => {
      const first = await t.quiet("GET", `/api/session/${id}/message?limit=2`)
      t.note("first page", first.map((m: any) => m.type))
      const page = async (query: string) => { const r = await t.server.fetch("GET", `/api/session/${id}/message?${query}`); return r.body }
      let at = await page("limit=2")
      at = await page(`limit=2&cursor=${at.cursor.next}`)
      t.note("second page", at.data.map((m: any) => m.type))
      at = await page(`limit=2&cursor=${at.cursor.previous}`)
      t.note("back", at.data.map((m: any) => m.type))
      await t.call("GET", `/api/session/${id}/message?order=asc&cursor=x`)
      await t.call("GET", `/api/session/${id}/message?cursor=x`)
      for (const limit of [0, 200, 201]) { const r = await t.server.fetch("GET", `/api/session/${id}/message?limit=${limit}`); t.note(`limit ${limit}`, r.status === 200 ? r.body.data.length : r.body) }
      for (const limit of [0, 200, 201]) { const r = await t.server.fetch("GET", `/api/session?limit=${limit}`); t.note(`${limit} sessions`, r.status === 200 ? r.body.data.length : r.body) }
    })
    await t.step("another title", async () => { await t.call("PATCH", `/api/session/${id}`, { title: "" }); await t.server.until("the title", async () => (await t.quiet("GET", `/api/session/${id}`)).title === "A title") })
    await t.step("a model that is not there", async () => {
      await t.quiet("POST", `/api/session/${id}/model`, { model: { providerID: "fake", id: "gone" } })
      await t.say(id, "hello"); await t.idle(id)
      await t.quiet("POST", `/api/session/${id}/agent`, { agent: "nobody" })
      await t.say(id, "hello"); await t.idle(id)
    })
  }),
]
