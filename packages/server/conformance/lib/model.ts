// An OpenAI-compatible model whose answers depend only on the conversation. A user message steers it:
//   DO <tool> {json}   calls that tool        DO slow            streams words until the request is aborted
//   DO hang            never answers          DO fail <status>   answers with that HTTP status
//   DO later <text>    says it after a pause, so that whoever waits is certainly waiting
//   DO both {json} {json}   calls the shell tool twice in one step
type Msg = { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }
type Body = { messages: Msg[]; tools?: { function: { name: string } }[] } & Record<string, unknown>
export type Asked = { session: string; /** Whose cache it uses, if not its own. */ kin?: string; body: Body; last: string; aborted: boolean; done: boolean }

const text = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (p as { text?: string }).text ?? "").join("\n") : ""

const SUMMARY = "## Objective\n- Test the server\n\n## Work State\n### Completed\n- Said hello"

export class Model {
  readonly asked: Asked[] = []
  /** While set, every answer waits for it. Lets a test act while the model is "thinking". */
  gate: Promise<void> | undefined
  /** Tokens to report for a request. */
  size: (body: Body) => number = () => 10
  /** More about the tokens of an answer. */
  usage: object = {}
  /** How long a summary takes, in milliseconds. */
  summary = 0
  /** Every answer is a tool call that ends in the middle. */
  cutting = false
  failing = false
  /** Refuses a request as too long, the way the provider does. */
  refuses: (body: Body) => boolean = () => false
  private readonly server
  constructor() {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => this.answer(request) })
  }
  get url() {
    return `http://127.0.0.1:${this.server.port}/v1`
  }
  stop() {
    this.server.stop(true)
  }
  private async answer(request: Request): Promise<Response> {
    const body = (await request.json()) as Body
    const last = body.messages.at(-1)!
    const said = text(last.content)
    const system = body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => text(m.content)).join("\n")
    // opencode has a header of its own for the session, and names the one it is related to in the others.
    const session = request.headers.get("x-opencode-session-id") ?? request.headers.get("x-session-id") ?? ""
    const kin = [request.headers.get("x-session-affinity") ?? "none"].filter((id) => id !== session)
    const asked: Asked = { session, kin: kin.length ? kin.join(" ") : undefined, body, last: `${last.role}: ${said}`, aborted: false, done: false }
    this.asked.push(asked)
    request.signal.addEventListener("abort", () => { if (!asked.done) asked.aborted = true })
    // Call IDs come from the conversation, so they do not depend on what other sessions ask meanwhile.
    const turn = body.messages.filter((m) => m.role === "assistant").length
    const encoder = new TextEncoder()
    const id = `chatcmpl-${turn}`
    const chunk = (delta: object, finish: string | null = null) =>
      encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    const end = (reason: string) => [
      chunk({}, reason),
      encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage: { prompt_tokens: this.size(body), completion_tokens: 5, total_tokens: this.size(body) + 5, ...this.usage } })}\n\ndata: [DONE]\n\n`),
    ]
    const stream = (parts: Uint8Array[]) => {
      asked.done = true
      return new Response(new Blob(parts as BlobPart[]).stream(), { headers: { "content-type": "text/event-stream" } })
    }
    const say = (words: string) =>
      stream([chunk({ role: "assistant", content: "" }), ...words.split(/(?<= )/).map((t) => chunk({ content: t })), ...end("stop")])
    const call = (calls: { name: string; args: object }[]) =>
      stream([
        chunk({ role: "assistant", content: null, tool_calls: calls.map((c, index) => ({ index, id: `call_t${turn}n${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }),
        ...end("tool_calls"),
      ])
    const forever = (word?: (i: number) => string) =>
      new Response(
        new ReadableStream({
          async start(c) {
            try {
              for (let i = 0; !request.signal.aborted && i < 2400; i++) {
                if (word) c.enqueue(chunk({ content: word(i) }))
                await Bun.sleep(25)
              }
              asked.done = !request.signal.aborted
              for (const e of end("stop")) c.enqueue(e)
              c.close()
            } catch {}
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    if (this.gate) await this.gate
    if (this.cutting && body.tools?.length) return stream([chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_t${turn}`, type: 'function', function: { name: 'write', arguments: '{"path":"a.txt","content":"aaa' } }] }), ...end('length')])
    if (this.refuses(body)) return Response.json({ error: { message: "This model's maximum context length is 4096 tokens.", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 })
    if (said.includes("<template>")) { await Bun.sleep(this.summary); return say(SUMMARY) }
    // The title is thought up beside the answer. It comes late, so that the two always end in the same order.
    if (!body.tools?.length && /title/i.test(system)) { await Bun.sleep(900); return say("A title") }
    if (!body.tools?.length) return say(SUMMARY)
    if (last.role === "tool") return say(`Tool said: ${said.split("\n")[0]!.split(" ").slice(0, 9).join(" ")}`)
    const order = [...said.matchAll(/DO (\w+)(?: (.*))?/g)].at(-1)
    if (!order) return say(`You said: ${said.split("\n").at(-1)!.slice(0, 80)}`)
    const [, name, rest = ""] = order
    if (name === "slow") return forever((i) => `word${i} `)
    if (name === "later") { await Bun.sleep(900); return say(rest) }
    if (name === "hang") return forever()
    // Says a few words and then nothing, so that the answer stays unfinished.
    if (name === "half") return forever((i) => (i < 3 ? `half${i} ` : ""))
    if (name === "fail") return Response.json({ error: { message: `failed on purpose with ${rest}`, type: "test" } }, { status: Number(rest) })
    if (name === "both") {
      const at = rest.indexOf("} {") + 1
      return call([rest.slice(0, at), rest.slice(at + 1)].map((args) => ({ name: "shell", args: JSON.parse(args) })))
    }
    let args: object
    try { args = rest ? JSON.parse(rest) : {} } catch { return say(`Not a command: ${rest.slice(0, 40)}`) }
    return call([{ name: name!, args }])
  }
}
