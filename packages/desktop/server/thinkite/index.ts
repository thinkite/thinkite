import { handOverIdentity } from "./hand-over.ts";
import { resolveThinkiteHome } from "./home.ts";
import { createServerDiscovery, isTooNew } from "./registry.ts";
import {
  createServerStarter,
  isUpToDate,
  type ResolveServer,
  stopServer,
} from "./service.ts";

export interface ServerLinkOptions {
  /** Override THINKITE_HOME. */
  homeDir?: string;
  /** Thinkite's server, the program. `THINKITE_SERVER` names another one. */
  server?: string;
}

export { resolveThinkiteHome } from "./home.ts";
export type { ServerConnection } from "./registry.ts";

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
}

/**
 * The app's side of Thinkite's server: finds or starts it. Everything else is
 * the server's, devices that connect from elsewhere included.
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

  const stop = () => {
    isOver = true;
  };
  return {
    server,
    stop,
    async stopWithServer() {
      stop();
      await stopServer(program);
    },
  };
}
