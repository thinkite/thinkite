// Three MCP servers to test against: one inside the client (over a WebSocket), one started as a command, one remote
// server that wants a login.
import type { Context } from "./scenario"

const TOOL = { name: "open", description: "Open a page", inputSchema: { type: "object", properties: { url: { type: "string" } } } }

export function clientMcp(t: Context, answer: "reply" | "never" = "reply") {
  const url = `${t.server.base.replace("http", "ws")}${t.at("/api/experimental/client-mcp")}&name=panel`
  const ws = new WebSocket(url, { headers: t.server.headers } as never)
  t.used.add("WS /api/experimental/client-mcp")
  const calls: unknown[] = []
  let ready = false
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data))
    const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }))
    if (m.method === "initialize") reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "panel", version: "1" } })
    else if (m.method === "tools/list") { reply({ tools: [TOOL] }); ready = true }
    else if (m.method === "tools/call") { calls.push(m.params); if (answer === "reply") reply({ content: [{ type: "text", text: "page opened" }] }) }
    else if (m.id !== undefined && m.method) reply({})
  })
  return { ws, calls, ready: () => t.server.until("the client's tools", () => ready).then(() => t.quietEvents(400)) }
}

/** A remote MCP server with its own login: refuses calls without the token its /token endpoint hands out. */
export function remoteMcp() {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url), base = url.origin
      seen.push(`${request.method} ${url.pathname}`)
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] })
      if (url.pathname.startsWith("/.well-known/")) return Response.json({
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      })
      if (url.pathname === "/register") {
        // Every program has its own name and picture.
        const { client_name, client_uri, logo_uri, ...rest } = (await request.json()) as Record<string, unknown>
        return Response.json({ ...rest, client_id: "client-1" }, { status: 201 })
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await request.text())
        if (form.get("code") !== "good") return Response.json({ error: "invalid_grant" }, { status: 400 })
        return Response.json({ access_token: "token-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" })
      }
      if (url.pathname !== "/mcp") return new Response("not found", { status: 404 })
      if (request.headers.get("authorization") !== "Bearer token-1")
        return new Response("login needed", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } })
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const m = (await request.json()) as any
      if (m.id === undefined) return new Response(null, { status: 202 })
      const result =
        m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "remote", version: "1" } }
        : m.method === "tools/list" ? { tools: [{ ...TOOL, name: "ping" }] }
        : m.method === "tools/call" ? { content: [{ type: "text", text: "pong" }] } : {}
      return Response.json({ jsonrpc: "2.0", id: m.id, result })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/mcp`, seen, stop: () => server.stop(true) }
}
