// The ports that the phone opens on its own localhost: those of the servers
// that the agent shows to the user, in every project. The agent registers
// them with the server's `server` tool, so a database never gets here.

import type { ForwardPort } from "@thinkite/protocol";
import { authorization } from "./opencode/client.ts";
import type { ResolveOpencode } from "./opencode/service.ts";

export class ForwardedPorts {
  private readonly listeners = new Set<(ports: ForwardPort[]) => void>();

  constructor(
    private readonly resolve: ResolveOpencode,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async list(): Promise<ForwardPort[]> {
    const conn = await this.resolve();
    const res = await this.fetchImpl(
      new URL("/api/experimental/server", conn.baseUrl),
      {
        headers: { authorization: authorization(conn) },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) throw new Error(`server list: ${res.status}`);
    const { data } = (await res.json()) as {
      data: Array<ForwardPort & { status: string }>;
    };
    return data
      .filter((s) => s.status === "running")
      .map(({ port, directory, name }) => ({ port, directory, name }));
  }

  subscribe(listener: (ports: ForwardPort[]) => void): () => void {
    // Its own entry, even for a function that listens already.
    const entry = (ports: ForwardPort[]) => listener(ports);
    this.listeners.add(entry);
    return () => void this.listeners.delete(entry);
  }

  /** The server says that something changed. */
  async changed(): Promise<void> {
    if (this.listeners.size === 0) return;
    const ports = await this.list().catch(() => null);
    if (ports === null) return;
    for (const listener of this.listeners) listener(ports);
  }
}
