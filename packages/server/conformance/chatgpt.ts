// Sign in with ChatGPT, with an OpenAI that is made up: its login server and its models.
//   bun conformance/chatgpt.ts target/debug/thinkite
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const program = path.resolve(process.argv[2] ?? `${import.meta.dir}/../target/debug/thinkite`)
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chatgpt-"))), project = `${home}/project`
fs.mkdirSync(project)

let failed = 0
const check = (what: string, good: unknown, more: unknown = "") => { if (!good) failed++; console.log(good ? "ok  " : "FAIL", what, good ? "" : JSON.stringify(more)?.slice(0, 1200)) }
async function until<T>(what: string, is: () => T | Promise<T>) {
  for (const end = Date.now() + 15000; Date.now() < end; await Bun.sleep(20)) { const value = await is(); if (value) return value }
  throw new Error(`waited in vain for ${what}`)
}

// OpenAI.
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
let life = 3600, scope = SCOPE, claims: object = {}, count = 0, good = { access: "", refresh: "" }, refusing = false, usedUp = false, nonce = "", challenge = ""
const asked: { path: string; form: Record<string, string> }[] = [], calls: { body: any; headers: Headers }[] = []
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
const events = (list: object[]) => new Response(list.map((one: any, at) => `event: ${one.type}\ndata: ${JSON.stringify({ sequence_number: at, ...one })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
const openai = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch: async (request): Promise<Response> => {
    const { pathname } = new URL(request.url), refuse = (error: string, status = 400) => Response.json({ error, error_description: `made up: ${error}` }, { status })
    if (pathname.startsWith("/api/accounts/oauth/")) {
      const form = Object.fromEntries(new URLSearchParams(await request.text())), what = pathname.split("/").at(-1)!
      asked.push({ path: what, form })
      if (what === "revoke") return new Response(null, { status: 200 })
      if (form.grant_type === "refresh_token") {
        await Bun.sleep(100)
        if (refusing || form.refresh_token !== good.refresh || form.client_id !== "oaiapp_1") return refuse("invalid_grant")
      } else if (form.code !== "good" || createHash("sha256").update(form.code_verifier!).digest("base64url") !== challenge) return refuse("invalid_grant")
      count++; good = { access: `access-${count}`, refresh: `refresh-${count}` }
      const person = { iss: openai.url.origin, aud: "oaiapp_1", exp: Math.floor(Date.now() / 1000) + 600, nonce, sub: "u1", email: "ada@example.com", ...claims }
      return Response.json({ access_token: good.access, refresh_token: good.refresh, id_token: `${part({ alg: "RS256" })}.${part(person)}.x`, expires_in: life, scope, token_type: "Bearer" })
    }
    if (request.headers.get("authorization") !== `Bearer ${good.access}`) return Response.json({ error: { message: "bad token", code: "invalid_token" } }, { status: 401 })
    if (pathname === "/v1/models") {
      const model = (slug: string, more: object = {}) => ({ slug, display_name: slug.toUpperCase(), visibility: "list", supported_in_api: true, context_window: 300000, input_modalities: ["text", "image"], ...more })
      return Response.json({ models: [model("gpt-6.2-sol"), model("gpt-9-new"), model("gpt-6.1-sol", { visibility: "hide" }), model("gpt-6-sol", { supported_in_api: false })] })
    }
    const body = await request.json() as any
    calls.push({ body, headers: request.headers })
    if (usedUp) return Response.json({ error: { message: "You've hit your usage limit.", type: "rate_limit", code: "subscription_sharing_usage_limit_exceeded" } }, { status: 429 })
    const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello from the plan", annotations: [] }] }
    return events([
      { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "Hello from the plan" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } },
    ])
  },
})
const renewals = () => asked.filter((one) => one.form.grant_type === "refresh_token")

// The server.
const env = {
  PATH: process.env.PATH!, HOME: home, SHELL: "/bin/sh", TMPDIR: os.tmpdir(), THINKITE_DISABLE_MODELS_FETCH: "1", THINKITE_SERVER_PASSWORD: "secret", OPENAI_API_KEY: "a-key-that-must-not-be-used",
  THINKITE_CHATGPT_ISSUER: openai.url.origin, THINKITE_CHATGPT_API: `${openai.url.origin}/v1`,
  ...Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, `${home}/${name.toLowerCase()}`])),
}
let child: any, url = ""
async function serve() {
  let said = ""
  child = Bun.spawn([program, "serve", "--port", "0"], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  void (async () => { for await (const text of child.stdout) said += Buffer.from(text) })()
  url = (await until("the server", () => said.match(/listening on (\S+)/)))[1]!
}
async function ask(method: string, where: string, body?: object) {
  const answer = await fetch(url + where, { method, headers: { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }), text = await answer.text()
  return { status: answer.status, ...(text ? JSON.parse(text) : {}) } as any
}
const LOGIN = "/api/integration/openai/connect/oauth"
const provider = async () => (await ask("GET", "/api/integration/openai")).data, account = async () => (await provider()).connections.find((one: any) => one.type === "credential")
async function begin() {
  const { data } = await ask("POST", LOGIN, { methodID: "chatgpt" }), to = new URL(data.url)
  nonce = to.searchParams.get("nonce")!; challenge = to.searchParams.get("code_challenge")!
  const back = (more: object) => { const back = new URL(to.searchParams.get("redirect_uri")!); for (const [name, value] of Object.entries({ state: to.searchParams.get("state"), ...more })) back.searchParams.set(name, value as string); return back }
  return { id: data.attemptID as string, to, back, state: async () => (await ask("GET", `${LOGIN}/${data.attemptID}`)).data }
}
const DONE = { code: "good", client_id: "oaiapp_1" }
async function signIn(more: object = DONE) { const one = await begin(); await fetch(one.back(more)); return one.state() }
async function chat(text: string, id?: string, model = "gpt-6.2-sol") {
  id ??= (await ask("POST", "/api/session", { location: { directory: project }, model: { providerID: "openai", id: model } })).data.id as string
  await ask("POST", `/api/session/${id}/prompt`, { text })
  await ask("POST", `/api/experimental/session/${id}/wait`)
  const { data } = await ask("GET", `/api/session/${id}/message`), last = data.find((one: any) => one.type === "assistant")
  return { id, last, said: JSON.stringify(last ?? data) }
}

try {
  await serve()
  // Signing in.
  check("the first way to connect OpenAI", (await provider()).methods[0]?.id === "chatgpt", await provider())
  const first = await begin(), { searchParams: sent } = first.to
  check("where the browser goes", first.to.pathname === "/api/accounts/authorize" && sent.get("client_id") === "dynamic_agent_client" && sent.get("scope") === SCOPE && sent.get("resource") === "https://api.openai.com/v1" && /^urn:uuid:[0-9a-f-]{36}$/.test(sent.get("ext_agent_host_id")!) && /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(sent.get("redirect_uri")!), first.to)
  check("it waits", (await first.state()).status === "pending")
  await fetch(first.back({ ...DONE, state: "other" })); check("a wrong state", (await first.state()).status === "failed", await first.state())
  const again = await begin(); check("the computer keeps its name", again.to.searchParams.get("ext_agent_host_id") === sent.get("ext_agent_host_id"))
  await ask("DELETE", `${LOGIN}/${again.id}`); await until("nobody listens", () => fetch(again.back(DONE)).then(() => false, () => true)); check("given up", true)
  let state = await signIn({ error: "access_denied", error_description: "You said no" }); check("the user says no", state.status === "failed" && state.message === "You said no", state)
  state = await signIn({ ...DONE, code: "bad" }); check("a wrong code", state.status === "failed" && state.message.includes("made up: invalid_grant"), state)
  scope = "openid email"; state = await signIn(); check("no sharing", state.status === "failed" && state.message.includes("did not allow"), state); scope = SCOPE
  for (const [what, wrong] of Object.entries({ nonce: { nonce: "x" }, audience: { aud: "other" }, issuer: { iss: "https://example.com" }, end: { exp: 1 } })) { claims = wrong; state = await signIn(); check(`an identity with a wrong ${what}`, state.status === "failed" && state.message.includes("proof of identity"), state) }
  claims = {}; check("nothing was kept", !(await account()))
  const page = await begin(), shown = await fetch(page.back(DONE)); check("signed in", shown.ok && (await page.state()).status === "complete", await page.state())
  const known = await account(); check("the account says whose it is", known?.label === "ada@example.com" && known.method === "oauth", known)

  // Models and requests.
  const models = (await ask("GET", "/api/model")).data.filter((one: any) => one.providerID === "openai")
  check("only what the plan has", models.map((one: any) => one.id).sort().join() === "gpt-6.2-sol,gpt-9-new" && models.every((one: any) => one.cost.length === 0), models.map((one: any) => [one.id, one.cost]))
  const one = await chat("hi"); check("an answer", one.said.includes("Hello from the plan"), one.said)
  // The one for the title may be faster.
  const { body, headers } = calls.find((one) => one.body.tools)!, never = ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id"].filter((name) => name in body)
  check("what OpenAI wants to see", body.store === false && body.stream === true && !never.length && !body.input.some((item: any) => item.role === "system") && body.tools.every((tool: any) => ["function", "custom"].includes(tool.type)), { never, store: body.store, stream: body.stream, keys: Object.keys(body) })
  check("the session it belongs to", headers.get("session-id") === one.id, [...headers])

  // Renewing.
  const next = await begin(); check("the next login is the same app", next.to.searchParams.get("client_id") === "oaiapp_1" && !next.to.searchParams.has("agent_name_hint"), next.to)
  await fetch(next.back({ ...DONE, client_id: "oaiapp_2" })); check("not another one", (await next.state()).status === "failed", await next.state())
  const fresh = await begin(); check("an unfinished login is not repeated", fresh.to.searchParams.get("client_id") === "dynamic_agent_client" && fresh.to.searchParams.get("agent_name_hint") === "Thinkite", fresh.to); await fetch(fresh.back(DONE))
  state = await signIn({ code: "good" }); check("the name may be left out", state.status === "complete", state)
  life = 1; await signIn(); life = 3600
  const before = renewals().length; await Promise.all([chat("a"), chat("b"), ask("GET", "/api/model")])
  check("many at once renew it once", renewals().length === before + 1, renewals()); check("and use the new one", calls.at(-1)!.headers.get("authorization") === `Bearer ${good.access}`)
  life = 1; await signIn(); child.kill(); await child.exited; await serve(); life = 3600
  const later = await chat("after a restart", one.id); check("after a restart it still goes on", later.said.includes("Hello from the plan"), later.said)

  // Trouble.
  usedUp = true; let had = calls.length; const start = Date.now(), over = await chat("more"); usedUp = false
  check("a plan that is used up is not asked again and again", over.said.includes("hit your usage limit") && Date.now() - start < 5000 && calls.length - had <= 2, [over.said, calls.length - had])
  life = 1; await signIn(); refusing = true
  const ended = await chat("too late"), tries = renewals().length; check("the user hears that it has ended", ended.said.includes("Sign in again"), ended.said)
  had = calls.length; await chat("still too late"); check("then nobody is asked any more, and no key is used instead", renewals().length === tries && calls.length === had); check("the account is still there", (await account())?.label === "ada@example.com")
  refusing = false; life = 3600; state = await signIn(); check("signing in again", state.status === "complete" && (await chat("again")).said.includes("Hello from the plan"), state)

  // By hand.
  await begin()
  const far = await begin(), complete = (code: string) => ask("POST", `${LOGIN}/${far.id}/complete`, { code })
  const half = await complete("good"); check("the code alone is not enough", half.status === 400 && half.message.includes("whole address"), half)
  const near = await begin(), pasted = await ask("POST", `${LOGIN}/${near.id}/complete`, { code: near.back(DONE).href }); check("the pasted address", pasted.status === 204 && (await near.state()).status === "complete", pasted)

  // Leaving.
  const { refresh } = good; await ask("DELETE", `/api/credential/${(await account()).id}`)
  await until("the end", () => asked.find((one) => one.path === "revoke" && one.form.token === refresh && one.form.client_id === "oaiapp_1")); check("OpenAI hears about the end", !(await account()))
  const back = await begin(); check("the app stays the same afterwards", back.to.searchParams.get("client_id") === "oaiapp_1", back.to); await fetch(back.back(DONE))
  await ask("POST", "/api/integration/openai/connect/key", { key: "x" }); const key = await account(); check("a key takes its place", key?.method === "key", key)
} finally {
  child?.kill(); await child?.exited; openai.stop(true); fs.rmSync(home, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : "all fine")
process.exit(failed ? 1 : 0)
