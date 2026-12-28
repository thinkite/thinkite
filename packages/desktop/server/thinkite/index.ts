import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { AgentTools } from "./agent-tools.ts";
import { followEvents } from "./events.ts";
import { handOverIdentity } from "./hand-over.ts";
import { resolveThinkiteHome } from "./home.ts";
import type { AgentTool } from "./mcp-connection.ts";
import { createServerDiscovery, isTooNew } from "./registry.ts";
import { createRemoteControl, type RemoteControl } from "./remote-control.ts";
import {
  createServerStarter,
  isUpToDate,
  type ResolveServer,
  stopServer,
} from "./service.ts";
import { createSharing, type Sharing } from "./sharing.ts";

export interface ServerLinkOptions {
  /** Override THINKITE_HOME. */
  homeDir?: string;
  /** Thinkite's server, the program. `THINKITE_SERVER` names another one. */
  server?: string;
  /**
   * Tools of the host process, served to the server's sessions
   * (the desktop app's browser tools).
   */
  tools?: AgentTool[];
}

export { resolveThinkiteHome } from "./home.ts";
export type { AgentTool, ToolOutcome } from "./mcp-connection.ts";
export type { ServerConnection } from "./registry.ts";
export type {
  RegistrationProof,
  RemoteControl,
  RemoteControlStatus,
} from "./remote-control.ts";

export { type Asking, type Sharing, SharingError } from "./sharing.ts";

export interface ServerLink {
  /** Leaves the server running. */
  stop(): void;
  /** Ends the server too, and all that it is doing. */
  stopWithServer(): Promise<void>;
  /**
   * Address + Basic credentials of the user's server, for the desktop's page,
   * which talks to it directly. It is started if it doesn't run
   * (service.ts). Rejects when it can't be, or is too new for this
   * app.
   */
  server: ResolveServer;
  /** Whether signed-in devices can reach this computer, and whose. */
  remoteControl: RemoteControl;
  /** The API keys that all devices of the account use. */
  sharing: Sharing;
}

/**
 * The app's side of Thinkite's server: finds or starts it, and gives its
 * sessions the tools of this process. Everything else is the server's,
 * devices that connect from elsewhere included.
 */
export function connectServer(options: ServerLinkOptions = {}): ServerLink {
  handOverIdentity(options.homeDir ?? resolveThinkiteHome());

  // The user's one server. Another program may replace it with a newer one at
  // any time, which the next probe picks up.
  const discovery = createServerDiscovery({
    onChange: (next) =>
      console.log(
        next === null
          ? "[thinkite] the server is gone"
          : `[thinkite] server ${next.version} pid ${next.pid} at ${next.baseUrl}`,
      ),
  });
  const program = process.env.THINKITE_SERVER || options.server;
  const startServer = createServerStarter(program);
  // Once per run: a server that is there may be older than ours.
  let isChecked = false;
  let isOver = false;
  const server: ResolveServer = async () => {
    // The page asks as soon as the server is gone.
    if (isOver) throw new Error("Thinkite is quitting");
    let found = await discovery.resolve();
    // A server that is new enough is used as it is. Starting one waits for
    // the user's shell, for seconds with some, and the window stays blank.
    if (
      found !== null &&
      !isChecked &&
      !(await isUpToDate(found.version, program))
    )
      found = null;
    if (found === null) {
      await startServer();
      discovery.invalidate();
      found = await discovery.resolve();
    }
    if (found === null) throw new Error("the server is gone again");
    isChecked = true;
    if (isTooNew(found.version)) {
      throw new Error(
        `Thinkite needs an update to work with server ${found.version}`,
      );
    }
    return found;
  };

  const tools = new AgentTools({
    resolve: server,
    version: PROTOCOL_VERSION,
    tools: options.tools ?? [],
    log: (message) => console.log(`[thinkite] ${message}`),
  });
  const following = new AbortController();
  void followEvents(
    server,
    (event) => {
      // The first sign of life is the message that the agent answers next.
      const directory = event.location?.directory;
      if (event.type.startsWith("session.") && directory)
        void tools.serve(directory);
    },
    following.signal,
  );

  const stop = () => {
    isOver = true;
    following.abort();
    tools.stop();
  };
  return {
    server,
    remoteControl: createRemoteControl(server),
    sharing: createSharing(server),
    stop,
    async stopWithServer() {
      stop();
      await stopServer(program);
    },
  };
}
