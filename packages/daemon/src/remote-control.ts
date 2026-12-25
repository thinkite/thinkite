// Remote control: the switch that decides whether this host listens for
// signed-in devices at all, and for which account.
//
// Off by default. While on, one IrohPeerServer runs for the owner; it is
// the only thing that accepts remote connections, so stopping it is what
// turns remote control off. One server per owner — a change of owner
// stops the old server (dropping the previous owner's devices) before
// the new one starts.

import type { IrohPeerServer } from "./iroh-peer-server.ts";
import {
  clearRemoteControlState,
  loadRemoteControlState,
  saveRemoteControlState,
} from "./remote-control-state.ts";

export interface RemoteControlStatus {
  /** It can be turned on at all: false without an account service key,
   *  when no device could ever be let in. */
  available: boolean;
  /** Remote control is on: `ownerId`'s devices may connect. */
  enabled: boolean;
  /** The account it is on for; null while off. */
  ownerId: string | null;
  /** The iroh listener is up. False while enabled means it failed to
   *  start — devices cannot connect until a later `enable` succeeds. */
  listening: boolean;
}

export interface RemoteControl {
  status(): RemoteControlStatus;
  /**
   * Turn remote control on for an account and remember it across
   * restarts. From then on a device gets in only with a credential the
   * account service issued to that account for this host. Enabling for a
   * different account drops the previous owner's devices first. Rejects
   * when the listener cannot start; remote control stays on and the next
   * start retries.
   */
  enable(ownerId: string): Promise<void>;
  /** Turn remote control off: stop listening, drop every remote
   *  connection at once, forget the owner. Call it on sign-out. */
  disable(): Promise<void>;
}

export interface RemoteControlOptions {
  /** $THINKITE_HOME, where the on/off state is kept. */
  home: string;
  /** False when no account service key is configured: nothing could
   *  ever be admitted, so turning remote control on is refused. */
  canVerify: boolean;
  /** Build (not start) the server that admits `ownerId`'s devices. */
  createServer: (ownerId: string) => IrohPeerServer;
}

export interface RemoteControlHandle extends RemoteControl {
  /** Turn remote control back on if it was on at the last shutdown.
   *  Resolves once the listener is up, or immediately when it was off. */
  resume(): Promise<void>;
  /** Stop listening for this run only; the state on disk is kept, so the
   *  next start resumes. */
  shutdown(): Promise<void>;
  /** The running server, for counters; null while not listening. */
  server(): IrohPeerServer | null;
}

export function createRemoteControl(
  options: RemoteControlOptions,
): RemoteControlHandle {
  const { home } = options;
  let current: { ownerId: string; server: IrohPeerServer | null } | null = null;

  // Transitions run one at a time, in call order.
  let tail: Promise<void> = Promise.resolve();
  const serialize = (step: () => Promise<void>): Promise<void> => {
    const run = tail.then(step);
    tail = run.catch(() => undefined);
    return run;
  };

  const stopListening = async () => {
    const server = current?.server;
    current = null;
    await server?.stop();
  };

  const listenFor = async (ownerId: string) => {
    const server = options.createServer(ownerId);
    current = { ownerId, server: null };
    try {
      await server.start();
    } catch (err) {
      await server.stop().catch(() => undefined);
      throw err;
    }
    current.server = server;
  };

  const enable = (ownerId: string) =>
    serialize(async () => {
      if (ownerId === "") throw new Error("remote control needs an owner");
      if (!options.canVerify) {
        throw new Error(
          "remote control is unavailable: no account service key is configured",
        );
      }
      if (current?.ownerId === ownerId && current.server) return;
      await stopListening();
      // Persist before listening: the previous owner is gone from disk
      // before the new one can be reached, and a failed start is retried
      // at the next launch instead of silently forgotten.
      saveRemoteControlState(home, { ownerId });
      await listenFor(ownerId);
    });

  return {
    status: () => ({
      available: options.canVerify,
      enabled: current !== null,
      ownerId: current?.ownerId ?? null,
      listening: current?.server != null,
    }),
    enable,
    disable: () =>
      serialize(async () => {
        clearRemoteControlState(home);
        await stopListening();
      }),
    // Resuming before anyone has re-checked the sign-in admits nobody
    // new: a device still needs a credential the service issued to this
    // owner for this host.
    resume: async () => {
      const saved = loadRemoteControlState(home);
      if (saved !== null) await enable(saved.ownerId);
    },
    shutdown: () => serialize(stopListening),
    server: () => current?.server ?? null,
  };
}
