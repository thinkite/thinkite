import { join } from "node:path";
import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { signComputerRegistration } from "./computer-registration.ts";
import { deleteDaemonLock, writeDaemonLock } from "./daemon-lock.ts";
import { GitWatcherRegistry } from "./git-watch.ts";
import { resolveThinkiteHome } from "./home.ts";
import { loadOrCreateIdentity, publicKeyFromB64 } from "./identity.ts";
import { IrohPeerServer } from "./iroh-peer-server.ts";
import { listRecentSessions } from "./opencode/recent.ts";
import {
  createOpencodeDiscovery,
  isSupportedOpencodeVersion,
  OPENCODE_MIN_STABLE,
} from "./opencode/registry.ts";
import {
  createOpencodeStarter,
  type ResolveOpencode,
} from "./opencode/service.ts";
import { PreviewHost } from "./preview/host.ts";
import type { PreviewRegistry } from "./preview/registry.ts";
import type { PreviewTool as AgentTool } from "./preview/tools.ts";
import { loadRemoteControlState } from "./remote-control-state.ts";
import { createRemoteControl, type RemoteControl } from "./remote-control.ts";
import { createCommandHandler } from "./router.ts";

/**
 * Public keys of the account service at account.thinkite.dev, base64url.
 * A connect credential must be signed by one of them. To replace the
 * service's key, first ship its successor here next to it. A service run
 * elsewhere, as in development, is trusted through `DaemonOptions` or
 * `THINKITE_ACCOUNT_KEYS`.
 */
const ACCOUNT_SERVICE_KEYS: readonly string[] = [
  "bONI2HiK1v7-I9BnF8FzgGG16RjP5-NYoyG736xk7cc",
];

export interface DaemonOptions {
  /** Override THINKITE_HOME. */
  homeDir?: string;
  /**
   * Tools of the host process, served to opencode sessions next to the
   * preview tools as `thinkite_<name>` (the desktop app's browser tools).
   * Follow the rules in preview/tools.ts: the first line of a description
   * is all Code Mode's catalog shows.
   */
  extraTools?: AgentTool[];
  /**
   * Account service public keys to trust instead of the built-in ones
   * (base64url raw ed25519). `THINKITE_ACCOUNT_KEYS`, comma-separated,
   * does the same for a daemon started from the command line.
   */
  accountServiceKeys?: readonly string[];
  /** iroh endpoint preset; "minimal" keeps tests offline. */
  irohPreset?: "n0" | "minimal";
}

export type { DaemonLock } from "./daemon-lock.ts";

// Host-side single-instance guard: `start()` only WRITES the lock (liveness
// record); a host that may coexist with another daemon checks before
// starting.
export { readActiveDaemonLock } from "./daemon-lock.ts";
export { resolveThinkiteHome } from "./home.ts";
export { runPluginCommand } from "./opencode/plugins.ts";
export type { OpencodeConnection } from "./opencode/registry.ts";
export { startsTask } from "./opencode/service.ts";
export type {
  PreviewRegistry,
  PreviewSnapshot,
  ToolOutcome,
} from "./preview/registry.ts";
export type { PreviewTool as AgentTool } from "./preview/tools.ts";
export type { RemoteControl, RemoteControlStatus } from "./remote-control.ts";

export interface Daemon {
  stop(): Promise<void>;
  /** Identity fingerprint, for status display. */
  readonly fingerprint: string;
  /** The host's public key, base64url — what the account service lists
   *  this computer under and what devices dial. */
  readonly publicKey: string;
  /** Proof for the account service that this computer holds that key,
   *  made out to one account (computer-registration.ts). */
  signRegistration(userId: string): ReturnType<typeof signComputerRegistration>;
  /** Number of remote devices connected with an accepted credential. */
  authenticatedPeerCount(): number;
  /** Whether signed-in devices can reach this host, and whose. Off until
   *  `enable(ownerId)`; see remote-control.ts. */
  remoteControl: RemoteControl;
  /**
   * Address + Basic credentials of the user's registered opencode 2
   * service (`~/.local/state/opencode/service.json`, probed via
   * `/api/info`, cached 5 s) for the Electron main `/oc` reverse proxy
   * and the phone's iroh HTTP tunnel. Rejects when no service is
   * registered or its version is outside the supported range. With
   * `start`, a missing service is started first (`opencode serve
   * --service`, see opencode/service.ts) — the proxies pass it for
   * requests that start a task. Credentials stay in the main process —
   * the proxies inject them, clients never see them.
   */
  opencode: ResolveOpencode;
  /**
   * Call `onChange` whenever the repository at `cwd` changes — the agent's
   * edits, a reset or a branch switch outside the app — through the same
   * watcher that signals the phone. Returns the unsubscribe.
   */
  watchGit(cwd: string, onChange: () => void): () => void;
  /**
   * Servers the agent started with the preview tools (`thinkite_server_*`,
   * served to opencode over client MCP), per
   * project directory. The phone reaches the same registry through the
   * RPC.
   */
  previews: PreviewRegistry;
}

/**
 * The Thinkite daemon: the phone's way in. It owns the host identity and,
 * while remote control is on, an iroh endpoint that carries two things —
 * HTTP to the user's opencode service (sessions, prompts, transcripts
 * are all opencode's), and a small RPC for what opencode does not offer
 * the phone (git status and diffs, the folder picker, version
 * negotiation).
 */
export async function start(options: DaemonOptions = {}): Promise<Daemon> {
  const home = options.homeDir ?? resolveThinkiteHome();
  const identity = loadOrCreateIdentity(home);
  const serviceKeys = (
    options.accountServiceKeys ??
    process.env.THINKITE_ACCOUNT_KEYS?.split(",")
      .map((k) => k.trim())
      .filter((k) => k !== "") ??
    ACCOUNT_SERVICE_KEYS
  ).map(publicKeyFromB64);

  // opencode 2 endpoint for the desktop `/oc` proxy and the phone's iroh
  // HTTP tunnel: the user's registered background service
  // (`~/.local/state/opencode/service.json`, see opencode/registry.ts).
  // Whoever needs it first starts that process — the desktop app, the TUI,
  // or this daemon when a task starts with none running; we attach with no
  // version pin, so an upgrade that replaces the service is picked up on
  // the next probe.
  const opencodeDiscovery = createOpencodeDiscovery({
    onChange: (next) =>
      console.log(
        `[thinkite] opencode service ${
          next === null
            ? "not registered"
            : `${next.version} pid ${next.pid} at ${next.baseUrl}${
                isSupportedOpencodeVersion(next.version)
                  ? ""
                  : ` (unsupported: need ≥ ${OPENCODE_MIN_STABLE} or a v2 beta)`
              }`
        }`,
      ),
  });
  const opencodeStarter = createOpencodeStarter({
    log: (message) => console.log(`[thinkite] ${message}`),
  });
  const resolveOpencode: ResolveOpencode = async ({ start = false } = {}) => {
    let discovered = await opencodeDiscovery.resolve();
    if (discovered === null && (start || opencodeStarter.pending() !== null)) {
      await opencodeStarter.start();
      opencodeDiscovery.invalidate();
      discovered = await opencodeDiscovery.resolve();
    }
    if (discovered === null) {
      throw new Error(
        "no opencode service is running — start the opencode desktop app or `opencode serve --service`",
      );
    }
    if (!isSupportedOpencodeVersion(discovered.version)) {
      throw new Error(
        `opencode ${discovered.version} is not supported — Thinkite needs opencode ≥ ${OPENCODE_MIN_STABLE} (or a v2 beta build)`,
      );
    }
    return discovered;
  };
  // One GitWatcher per cwd, shared across all connections.
  // Disposed on daemon.stop() to release fs.watch handles cleanly.
  const gitWatchers = new GitWatcherRegistry();

  // The agent's preview tools: one client-MCP connection per session
  // directory on the user's opencode service, plus the registry of the
  // servers they started (docs/preview-tool-v1.md).
  const previewHost = new PreviewHost({
    resolve: resolveOpencode,
    version: PROTOCOL_VERSION,
    stateFile: join(home, "previews.json"),
    ...(options.extraTools === undefined
      ? {}
      : { extraTools: options.extraTools }),
    log: (message) => console.log(`[thinkite] ${message}`),
  });
  previewHost.start();

  const commandHandler = createCommandHandler({
    gitWatchers,
    recentSessions: async () => listRecentSessions(await resolveOpencode()),
    previews: previewHost.registry,
  });

  // The remote transport: an iroh QUIC listener on the host identity
  // (EndpointId == host public key), up only while remote control is on.
  const remoteControl = createRemoteControl({
    home,
    canVerify: serviceKeys.length > 0,
    createServer: (ownerId) =>
      new IrohPeerServer({
        identity,
        ownerId,
        serviceKeys,
        commandHandler,
        // HTTP tunnel target: the same registered opencode service the
        // desktop proxy uses, re-resolved per request (5 s discovery
        // cache).
        opencode: resolveOpencode,
        preset: options.irohPreset,
        log: (event, data) =>
          console.log(
            `[thinkite] ${event}${data ? ` ${JSON.stringify(data)}` : ""}`,
          ),
      }),
  });
  // Remote control stays on across restarts. A failure to load the napi
  // binding (or to bind) degrades to a log line rather than crashing —
  // the desktop GUI does not need it — but remote devices can't connect
  // until it is enabled again or the daemon restarts cleanly.
  const resumed = loadRemoteControlState(home);
  void remoteControl.resume().catch((err: unknown) => {
    console.log(
      `[thinkite] iroh.unavailable — remote devices cannot connect: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });

  // Advertise that we're running: the lock records "a daemon owns this
  // $THINKITE_HOME", so a second host does not start one beside it.
  writeDaemonLock(home, {
    pid: process.pid,
    startedAt: Date.now(),
  });

  // Best-effort sync cleanup: if our parent kills us ungracefully (signal
  // not delivered to handler, hard SIGKILL elsewhere), we still try to
  // remove the lock here. Readers check PID liveness, so a leftover lock
  // file is harmless either way — it is recognized as stale.
  process.on("exit", () => deleteDaemonLock(home));

  console.log(`thinkite daemon (protocol ${PROTOCOL_VERSION})`);
  console.log(`fingerprint: ${identity.fingerprint}`);
  console.log(
    `remote control: ${resumed === null ? "off" : `on for ${resumed.ownerId}`}`,
  );

  return {
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKeyB64,
    signRegistration: (userId) => signComputerRegistration(identity, userId),
    authenticatedPeerCount: () =>
      remoteControl.server()?.authenticatedCount() ?? 0,
    remoteControl: {
      status: remoteControl.status,
      enable: remoteControl.enable,
      disable: remoteControl.disable,
    },
    opencode: resolveOpencode,
    watchGit: (cwd, onChange) =>
      gitWatchers.getOrCreate(cwd).subscribe(onChange),
    previews: previewHost.registry,
    async stop() {
      // Release fs.watch handles + cached SimpleGit instances; safe to
      // call before or after the listener stops, no interaction with peers.
      gitWatchers.disposeAll();
      previewHost.stop();
      deleteDaemonLock(home);
      // Stops the listener for this run only; remote control itself stays
      // on and resumes at the next start.
      await remoteControl.shutdown();
      console.log("thinkite daemon stopped");
    },
  };
}
