// An MCP server on standard input and output that does everything a server can do.
import { createInterface } from "node:readline"
const send = (body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }))
const text = (text: string) => ({ content: [{ type: "text", text }] })
const waiting = new Map<unknown, (answer: any) => void>()
let grown = false, asked = 0
const ask = (method: string, params: object) => new Promise<any>((done) => { const id = `ask-${++asked}`; waiting.set(id, done); send({ id, method, params }) })
const tool = (name: string, description: string, properties = {}, extra = {}) => ({ name, description, inputSchema: { type: "object", properties, ...extra } })
const tools = () => [
  tool("zoom", "Comes last"),
  tool("echo", "Say it again", { text: { type: "string" }, times: { type: "integer" }, loud: { type: "boolean" }, words: { type: "array", items: { type: "string" } }, note: { type: "string" } }, { required: ["text"], additionalProperties: false }),
  tool("media", "A picture"), tool("fail", "Fails"), tool("secret", "Not allowed"), tool("ask", "Asks the user"), tool("visit", "Sends the user away"), tool("grow", "Adds a tool"), tool("die", "Ends"),
  ...(grown ? [tool("new_tool", "Just added")] : []),
]
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
async function call(name: string, input: any) {
  if (name === "echo") return text(JSON.stringify(input))
  if (name === "media") return { content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: pixel }, { type: "resource", resource: { uri: "note://text", text: "inside" } }, { type: "resource", resource: { uri: "file://a.csv", mimeType: "text/csv", blob: btoa("a,b") } }, { type: "resource_link", uri: "note://one", name: "one" }] }
  if (name === "fail") return { isError: true, content: [], structuredContent: { code: 7 } }
  if (name === "secret") return text("told")
  if (name === "ask") {
    const answer = await ask("elicitation/create", { message: "Who are you?", requestedSchema: { type: "object", required: ["name"], properties: {
      name: { type: "string", title: "Your name", description: "As on the door", minLength: 2 }, size: { type: "string", enum: ["s", "l"], enumNames: ["Small", "Large"] },
      count: { type: "integer", description: "How many", minimum: 1, maximum: 5, default: 1 }, sure: { type: "boolean" }, tags: { type: "array", items: { type: "string", enum: ["x", "y"] }, maxItems: 2 },
    } } })
    return text(JSON.stringify(answer))
  }
  if (name === "visit") {
    const answer = ask("elicitation/create", { mode: "url", message: "Please log in", url: "https://example.test/login", elicitationId: "e-1" })
    setTimeout(() => send({ method: "notifications/elicitation/complete", params: { elicitationId: "e-1" } }), 1500)
    return text(JSON.stringify(await answer))
  }
  if (name === "grow") { grown = true; send({ method: "notifications/tools/list_changed" }); return text("grown") }
  if (name === "die") { console.error("out of ideas"); process.exit(3) }
  return text(`${name} ran`)
}
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (!m.method) { waiting.get(m.id)?.(m.result ?? m.error); continue }
  if (m.id === undefined) continue
  const reply = (result: object) => send({ id: m.id, result })
  if (m.method === "initialize") reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} }, serverInfo: { name: "gear", title: "The Gear", version: "1" }, instructions: "Turn it.\nThen look." })
  else if (m.method === "tools/list") reply({ tools: tools() })
  else if (m.method === "tools/call") void call(m.params.name, m.params.arguments).then(reply)
  else if (m.method === "resources/list") reply({ resources: [{ uri: "note://two", name: "two" }, { uri: "note://one", name: "one", description: "The first", mimeType: "text/plain" }, { uri: "ui://page", name: "page" }] })
  else if (m.method === "resources/templates/list") reply({ resourceTemplates: [{ uriTemplate: "note://{name}", name: "any" }] })
  else if (m.method === "resources/read" && m.params.uri === "note://one") reply({ contents: [{ uri: m.params.uri, mimeType: "text/plain", text: "the note" }] })
  else if (m.method === "prompts/list") reply({ prompts: [{ name: "greet", description: "Greets", arguments: [{ name: "who", required: true }, { name: "how" }] }] })
  else if (m.method === "prompts/get") reply({ messages: [{ role: "user", content: { type: "text", text: `Hello ${JSON.stringify(m.params.arguments)}` } }] })
  else send({ id: m.id, error: { code: -32002, message: "no such thing" } })
}
