import { type ForwardPort, IROH_TCP_ALPN } from "@thinkite/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { EndpointAddr, EndpointId } from "react-native-iroh-ffi";
import {
  forwardTcp,
  type TcpForwarderLike,
} from "react-native-iroh-ffi/extras";
import { base64UrlToBytes } from "./base64";
import { useComputerClient } from "./computer-client-context";
import { loadOrCreateIdentity } from "./identity";
import { getEndpoint } from "./iroh-wire";
import { settlePort } from "./port-wait";

// The Mac's dev servers on the phone's own localhost . While the app
// is in the foreground, the port of every server the agent shows to the user
// (the computer's forward-port list) gets a listener on
// 127.0.0.1:<same port>, tunnelled over thinkite/tcp/1 to that port on the
// Mac: a page's origin stays `localhost:<port>`, and it reaches its API on
// another port the same way. The listeners ride the app's one iroh
// endpoint (iroh-wire's getEndpoint).
//
// iOS may reclaim a suspended app's listening sockets (TN2277, notably on
// screen lock), so they all close when the app goes to the background and
// listen again when it comes back: about 0.4 s after a 6 min lock in the
// forward-tcp spike.

export interface ForwardState {
  /** The computer's list, as last heard (kept while in the background). */
  ports: readonly ForwardPort[];
  /** Ports with a listener up now. */
  listening: ReadonlySet<number>;
  /** Ports whose listener could not start, and why (a port taken on the
   *  phone: no other number is tried, the page's origin must stay). */
  failed: ReadonlyMap<number, string>;
}

let state: ForwardState = {
  ports: [],
  listening: new Set(),
  failed: new Map(),
};
const listeners = new Set<() => void>();

function set(next: Partial<ForwardState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Set by the PortForwarder while it is online. */
let ask: (() => Promise<void>) | null = null;
let listenAgain: (() => Promise<void>) | null = null;

/** One more port than the computer lists: a sign-in comes back to it. */
let extra: number | null = null;

export async function listenOn(port: number | null): Promise<void> {
  extra = port;
  await listenAgain?.();
}

/** The forwarding state for a link to `port`, as fresh as it has to be.
 *  `known` is false if the computer did not say whether a server is there. */
export async function forwardStateFor(
  port: number,
): Promise<ForwardState & { known: boolean }> {
  const known = await settlePort(port, {
    now: () => state,
    subscribe,
    ask: () => ask?.() ?? Promise.reject(new Error("offline")),
  });
  return { ...state, known };
}

/** Forget the ports of the computer the app is leaving. */
export function clearForwardedPorts(): void {
  set({ ports: [], failed: new Map() });
}

export function useForwardState(): ForwardState {
  return useSyncExternalStore(subscribe, () => state);
}

const toBuf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;

const ALPN = toBuf(Uint8Array.from(IROH_TCP_ALPN, (c) => c.charCodeAt(0)));

/**
 * Headless: keeps the listeners in step with the computer's forward-port
 * list while the app is in the foreground and the computer is online.
 * Mounted once, inside the ComputerClientProvider.
 */
export function PortForwarder(): null {
  const { client, connectionStatus, computer } = useComputerClient();
  const computerKey = computer?.publicKey;
  const online = connectionStatus === "online" && computerKey !== undefined;

  useEffect(() => {
    if (!online || computerKey === undefined) return;
    let alive = true;
    let foreground = AppState.currentState !== "background";
    let wanted: readonly ForwardPort[] = state.ports;
    const open = new Map<number, TcpForwarderLike>();
    // One reconcile at a time, so a quick background→active never leaves
    // two listeners on a port.
    let chain: Promise<void> = Promise.resolve();
    let unsubscribe: (() => Promise<void>) | null = null;

    const reconcile = () => {
      chain = chain.then(async () => {
        const target = new Set(
          alive && foreground ? wanted.map((p) => p.port) : [],
        );
        if (alive && foreground && extra !== null) target.add(extra);
        for (const [port, fw] of open) {
          if (target.has(port)) continue;
          open.delete(port);
          await fw.close().catch(() => undefined);
        }
        const failed = new Map(state.failed);
        for (const port of failed.keys())
          if (!target.has(port)) failed.delete(port);
        const toOpen = [...target].filter((p) => !open.has(p));
        if (toOpen.length > 0) {
          const endpoint = await getEndpoint(await loadOrCreateIdentity());
          const remote = new EndpointAddr(
            EndpointId.fromBytes(toBuf(base64UrlToBytes(computerKey))),
            undefined,
            [],
          );
          for (const port of toOpen) {
            try {
              open.set(
                port,
                await forwardTcp(endpoint, {
                  localPort: port,
                  remote,
                  alpn: ALPN,
                  header: toBuf(Uint8Array.of(port >> 8, port & 0xff)),
                  onError: (e) =>
                    console.warn(`[forward] ${port}: ${e.message()}`),
                }),
              );
              failed.delete(port);
            } catch (e) {
              failed.set(port, e instanceof Error ? e.message : String(e));
            }
          }
        }
        set({ listening: new Set(open.keys()), failed });
      });
    };

    // The list comes from the computer only while in the foreground: the
    // subscription is also what keeps the computer looking up ports.
    const follow = async () => {
      if (!alive || !foreground || unsubscribe !== null) return;
      try {
        const sub = await client.subscribeForwardPorts((ports) => {
          wanted = ports;
          set({ ports });
          reconcile();
        });
        if (!alive || !foreground) {
          void sub.unsubscribe().catch(() => undefined);
          return;
        }
        unsubscribe = sub.unsubscribe;
        wanted = await client.getForwardPorts();
        set({ ports: wanted });
      } catch (e) {
        console.warn("[forward] subscribe failed", e);
      }
      reconcile();
    };
    const askAgain = async () => {
      wanted = await client.getForwardPorts();
      set({ ports: wanted });
      reconcile();
      await chain;
    };
    ask = askAgain;
    const relisten = () => {
      reconcile();
      return chain;
    };
    listenAgain = relisten;
    const unfollow = () => {
      const u = unsubscribe;
      unsubscribe = null;
      void u?.().catch(() => undefined);
    };

    const sub = AppState.addEventListener("change", (s: AppStateStatus) => {
      if (s === "background" && foreground) {
        foreground = false;
        unfollow();
        reconcile();
      } else if (s === "active" && !foreground) {
        foreground = true;
        void follow();
      }
    });
    void follow();

    return () => {
      alive = false;
      if (ask === askAgain) ask = null;
      if (listenAgain === relisten) listenAgain = null;
      sub.remove();
      unfollow();
      reconcile();
    };
  }, [client, online, computerKey]);

  return null;
}
