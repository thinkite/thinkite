// The host's own tools (the desktop app's browser tools), served to the
// server's sessions over client MCP.
//
// One connection per directory: opencode scopes client tools to the exact
// directory, so one for `proj/web` is invisible to a session at `proj`. It
// is opened when a session there does something, and stays. If the agent's
// first request is faster, the agent hears of the tools with the second.

import { access } from "node:fs/promises";
import { type AgentTool, McpConnection } from "./mcp-connection.ts";
import type { ResolveOpencode } from "./opencode/service.ts";

export interface AgentToolsOptions {
  resolve: ResolveOpencode;
  version: string;
  /** The list must not change while the daemon runs: opencode compares a
   *  session's tools turn to turn. */
  tools: AgentTool[];
  log?: (message: string) => void;
}

export class AgentTools {
  private readonly connections = new Map<string, McpConnection>();
  private isStopped = false;

  constructor(private readonly options: AgentToolsOptions) {}

  stop(): void {
    this.isStopped = true;
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
  }

  /** Serve the tools to sessions in `directory` (idempotent). */
  async serve(directory: string): Promise<void> {
    if (this.options.tools.length === 0 || this.connections.has(directory))
      return;
    try {
      await access(directory);
    } catch {
      return;
    }
    if (this.isStopped || this.connections.has(directory)) return;
    this.connections.set(
      directory,
      new McpConnection({ ...this.options, directory }),
    );
  }
}
