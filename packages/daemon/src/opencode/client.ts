import { OpenCode } from "@opencode/client";
import type { OpencodeConnection } from "./registry.ts";
import type { ResolveOpencode } from "./service.ts";

export function authorization(conn: OpencodeConnection): string {
  return `Basic ${Buffer.from(`${conn.username}:${conn.password}`).toString("base64")}`;
}

/** What happens on the server, as far as the daemon looks at it. */
export interface ServerEvent {
  type: string;
  location?: { directory?: string };
  data?: unknown;
}

/** Follows the server's events until `signal` aborts, also those of the
 *  server that takes its place. Every stream begins with
 *  `server.connected`: what happened before it has to be read. */
export async function followEvents(
  resolve: ResolveOpencode,
  onEvent: (event: ServerEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  for (let delay = 1000; !signal.aborted;) {
    try {
      const conn = await resolve();
      const client = OpenCode.make({
        baseUrl: conn.baseUrl,
        headers: { authorization: authorization(conn) },
      });
      for await (const event of client.event.subscribe({ signal })) {
        delay = 1000;
        onEvent(event as ServerEvent);
      }
    } catch {
      // No server yet, or the stream broke off: retry.
    }
    if (signal.aborted) return;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}
