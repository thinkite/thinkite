// An MCP server on standard input and output.
import { createInterface } from "node:readline"
const reply = (id: unknown, body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...body }))
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (m.id === undefined) continue
  if (m.method === "initialize") reply(m.id, { result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "local", version: "1" }, instructions: "Use add for sums." } })
  else if (m.method === "tools/list") reply(m.id, { result: { tools: [
    { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, outputSchema: { type: "object", properties: { sum: { type: "number" } } } },
    { name: "broken", description: "Always fails", inputSchema: { type: "object", properties: {} } },
  ] } })
  else if (m.method === "tools/call" && m.params.name === "add") { const sum = m.params.arguments.a + m.params.arguments.b; reply(m.id, { result: { content: [{ type: "text", text: JSON.stringify({ sum }) }], structuredContent: { sum } } }) }
  else if (m.method === "tools/call") reply(m.id, { result: { isError: true, content: [{ type: "text", text: "it broke" }] } })
  else if (m.method === "resources/list") reply(m.id, { result: { resources: [{ uri: "note://one", name: "one", mimeType: "text/plain" }] } })
  else if (m.method === "resources/templates/list") reply(m.id, { result: { resourceTemplates: [] } })
  else if (m.method === "resources/read") reply(m.id, { result: { contents: [{ uri: m.params.uri, mimeType: "text/plain", text: "the note" }] } })
  else reply(m.id, { error: { code: -32601, message: "no such method" } })
}
