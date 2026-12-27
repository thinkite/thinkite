// Same-origin reverse proxy to the daemon-owned `opencode serve`:
// `/oc/*` on this server → the opencode server, with `/oc` stripped and
// Basic auth injected. Credentials never reach the renderer — the
// renderer builds its oc-client with `baseUrl: `${location.origin}/oc``.
//
// Approach ported from `spikes/oc-proxy/proxy.ts`: stream bodies both ways
// (SSE passes through untouched), drop `accept-encoding` so SSE stays
// unbuffered, flush headers on event streams, and drop the upstream
// request when the client goes away. Deliberately NOT the spike's
// whole-server wrapper or its QUIC half-open settings — this mounts into
// the existing node http server, whose defaults are fine for plain
// request/response + SSE streaming.

import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

export interface OcUpstream {
  baseUrl: string;
  username: string;
  password: string;
}

/** Strip the `/oc` mount prefix (`/oc` → `/`, `/oc/api/x` → `/api/x`). */
export function stripOcPrefix(url: string): string {
  if (url === "/oc") return "/";
  if (url.startsWith("/oc/")) return url.slice(3);
  return url;
}

/** What to ask the opencode server for `req`, with its credentials. Null when
 *  the address makes no sense. */
function forwarded(req: IncomingMessage, upstream: OcUpstream) {
  let target: URL;
  try {
    target = new URL(stripOcPrefix(req.url ?? "/"), upstream.baseUrl);
  } catch {
    return null;
  }
  const headers: Record<string, string | string[] | undefined> = {
    ...req.headers,
  };
  delete headers["accept-encoding"];
  headers.authorization = `Basic ${Buffer.from(`${upstream.username}:${upstream.password}`).toString("base64")}`;
  headers.host = target.host;
  return {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers,
  };
}

export function handleOcProxy(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: OcUpstream,
): void {
  const options = forwarded(req, upstream);
  if (options === null) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("bad request");
    return;
  }
  const up = httpRequest(options, (ures) => {
    res.writeHead(ures.statusCode ?? 502, ures.headers);
    const contentType = ures.headers["content-type"];
    if (
      typeof contentType === "string" &&
      contentType.includes("text/event-stream")
    ) {
      res.flushHeaders();
    }
    ures.pipe(res);
    // The service went away mid-response (stopped, or replaced by a newer
    // one): end ours too, or an event stream hangs until its idle timeout.
    ures.on("close", () => {
      if (!ures.complete) res.destroy();
    });
    ures.on("error", () => res.destroy());
  });
  up.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  // Client went away (navigated, aborted) → drop the upstream request so
  // a tailed SSE stream doesn't linger on the opencode server.
  res.on("close", () => up.destroy());
  req.on("error", () => up.destroy());
  req.pipe(up);
}

/**
 * The same for a WebSocket (a session's terminals): the server answers the
 * upgrade, and from then on both sides are joined byte by byte.
 */
export function handleOcUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  upstream: OcUpstream,
): void {
  const options = forwarded(req, upstream);
  if (options === null) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  const up = httpRequest(options);
  const answer = (ures: IncomingMessage) => {
    const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}`];
    for (let i = 0; i < ures.rawHeaders.length; i += 2)
      lines.push(`${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  };
  up.on("upgrade", (ures, server, first) => {
    answer(ures);
    socket.write(first);
    server.write(head);
    server.on("error", () => socket.destroy());
    server.on("close", () => socket.destroy());
    socket.on("close", () => server.destroy());
    socket.pipe(server).pipe(socket);
  });
  // The server refused, for instance because there is no such terminal.
  up.on("response", (ures) => {
    ures.resume();
    answer(ures);
    socket.end();
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
  up.end();
}
