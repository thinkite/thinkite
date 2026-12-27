// An MCP server whose tools have every kind of schema and result, for scripts.
import { createInterface } from "node:readline"
const send = (id: unknown, result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
const object = (properties: object, extra = {}) => ({ type: "object", properties, ...extra })
const text = { type: "string" }
const tools = [
  { name: "list_users", description: "List the users.\nWith every field.", inputSchema: object({ limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "How many" }, order: { enum: ["asc", "desc"] }, tags: { type: "array", items: { type: "string", minLength: 2 }, uniqueItems: true } }), outputSchema: object({ users: { type: "array", items: object({ id: text, admin: { type: "boolean" } }, { required: ["id"] }) } }, { required: ["users"] }), annotations: { readOnlyHint: true } },
  { name: "list_user_groups", description: "List groups a user is in", inputSchema: object({ user: { type: "string", description: "The user.\n\nBy ID or name", pattern: "^\\w+$" } }, { required: ["user"], additionalProperties: false }) },
  { name: "createIssue", description: "Create an issue in the tracker */ really", inputSchema: object({
    title: { type: "string", minLength: 1, maxLength: 80 }, "due-date": { type: ["string", "null"], format: "date" }, kind: { const: "bug" }, old: { type: "string", deprecated: true },
    owner: { $ref: "#/$defs/person" }, either: { anyOf: [{ type: "string" }, { type: "number", exclusiveMinimum: 0 }] }, both: { allOf: [object({ a: text }), object({ b: { anyOf: [text, { type: "null" }] } })] },
    labels: { type: "object", additionalProperties: { type: "integer", multipleOf: 2, description: "How often" } }, anything: {}, many: { type: "array", minItems: 1, maxItems: 3 }, nothing: { enum: [] },
  }, { required: ["title", "owner"], $defs: { person: object({ name: text, boss: { $ref: "#/$defs/person" } }, { required: ["name"], description: "Somebody" }) } }) },
  { name: "delete-issue", description: "Delete an issue", inputSchema: object({ id: { type: "number" } }, { required: ["id"] }) },
  { name: "json", description: "JSON as text", inputSchema: object({}) }, { name: "plain", description: "Plain text", inputSchema: object({}) }, { name: "empty", inputSchema: object({}) },
  { name: "picture", description: "A picture", inputSchema: object({}) }, { name: "fails", description: "Fails with data", inputSchema: object({}) }, { name: "echo", description: "Gives back what it got", inputSchema: object({ value: {} }) },
  { name: "slow", description: "Takes a moment", inputSchema: object({ ms: { type: "number" } }) }, { name: "搜索记录", description: "搜索聊天记录 and more", inputSchema: object({}) },
]
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const say = (...texts: string[]) => ({ content: texts.map((text) => ({ type: "text", text })) })
const call = (name: string, input: any): object => {
  if (name === "list_users") return { ...say("two users"), structuredContent: { users: [{ id: "ada", admin: true }, { id: "bob" }] } }
  if (name === "json") return say('{"a": [1, 2]}')
  if (name === "plain") return say("one", "two")
  if (name === "empty") return { content: [] }
  if (name === "picture") return { content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: pixel }] }
  if (name === "fails") return { isError: true, ...say("in words"), structuredContent: { code: 7 } }
  return say(JSON.stringify(input))
}
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (m.id === undefined) continue
  if (m.method === "initialize") send(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "shapes", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools })
  else if (m.method === "tools/call") setTimeout(() => send(m.id, call(m.params.name, m.params.arguments)), m.params.name === "slow" ? m.params.arguments.ms : 0)
  else if (m.method === "resources/list") send(m.id, { resources: [{ uri: "note://one", name: "one", description: "The first", mimeType: "text/plain" }] })
  else if (m.method === "resources/templates/list") send(m.id, { resourceTemplates: [{ uriTemplate: "note://{name}", name: "any" }] })
  else if (m.method === "resources/read") send(m.id, { contents: [{ uri: m.params.uri, mimeType: "text/plain", text: "the note" }] })
  else console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } }))
}
