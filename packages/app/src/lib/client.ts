import { t } from "@lingui/core/macro";
import {
  createClient,
  createChatStore,
  subscribeEvents,
  type Client,
} from "@thinkite/client";
import { useEffect } from "react";
import type { BiStreamLike } from "react-native-iroh-ffi";
import { account } from "./account-instance";
import { useComputerClient } from "./computer-client-context";
import { loadOrCreateIdentity } from "./identity";
import { createIrohFetch } from "./iroh-fetch";
import { closeHttpConnection, openHttpStream } from "./iroh-wire";
import { queryClient } from "./query-client";

// The phone's access to the server — the twin of
// packages/desktop/src/lib/client.ts. The desktop talks to the server directly;
// the phone tunnels HTTP/1.1 over iroh
// (`thinkite/http/1`) with the fetch shim in iroh-fetch.ts, so the
// generated client, its SSE parser, and the client store run unchanged.
// Basic auth is added at the computer's end.
//
// Connection gate: unlike desktop, the tunnel is only reachable while the
// computer's RPC connection is online (its credential admits the tunnel too), so
// `RuntimeGate` (mounted in the root layout) starts the store on the
// first `online`; later offline blips only drop the cached tunnel
// connection.

const DEV_BASE_URL = process.env.EXPO_PUBLIC_SERVER_URL;

/** Placeholder origin — only the path goes on the wire. */
const TUNNEL_BASE_URL = "http://daemon.iroh";

/** Fresh bi-stream per request on the computer's HTTP tunnel. */
async function openTunnelStream(): Promise<BiStreamLike> {
  const identity = await loadOrCreateIdentity();
  const computer = account.state.get().selected;
  if (computer === null) throw new Error(t`no computer selected`);
  return openHttpStream(identity, computer.publicKey);
}

let client: Client | null = null;

export function getClient(): Client {
  if (client === null) {
    client =
      DEV_BASE_URL !== undefined && DEV_BASE_URL !== ""
        ? // Dev override: a server's address through the global fetch.
          createClient({ baseUrl: DEV_BASE_URL })
        : createClient({
            baseUrl: TUNNEL_BASE_URL,
            fetch: createIrohFetch({ openStream: openTunnelStream }),
          });
  }
  return client;
}

export const chatStore = createChatStore({ client: getClient() });

/**
 * Start the runtime: read the session list and follow the bus.
 * Idempotent. Called by `RuntimeGate` when the computer connection is online.
 */
export function attachRuntime(): void {
  chatStore.start().catch((err: unknown) => {
    console.warn("[client] session list read failed:", err);
  });
}

/**
 * Computer went away: drop the cached tunnel connection so the next request
 * re-dials, and nothing else. The store stays up: its bus loop reconnects
 * with backoff and re-reads the list and open transcripts on
 * `server.connected`.
 */
export function detachRuntime(): void {
  closeHttpConnection();
}

/** The app is leaving this computer: forget what was read from it. */
export function resetRuntime(): void {
  closeHttpConnection();
  chatStore.reset();
}

// Which providers and models the computer has (use-server-models.ts, use-integrations.ts) may
// change there at any time, also while the phone was away.
const CATALOG_EVENTS = new Set([
  "server.connected",
  "integration.updated",
  "provider.updated",
  "model.updated",
]);
const CATALOG_KEYS = [
  "serverIntegrations",
  "serverCustomProvider",
  "serverModels",
  "serverProviders",
  "serverDefaultModel",
];

export function rereadCatalog(): void {
  for (const key of CATALOG_KEYS)
    void queryClient.invalidateQueries({ queryKey: [key] });
}

/**
 * Headless gate mounted inside `ComputerClientProvider`. It owns the
 * runtime's lifecycle off the same `ConnectionStatus` the status
 * badge reads, so the bus and the store never start before the phone is
 * online and re-open on every offline → online transition.
 */
export function RuntimeGate(): null {
  const { connectionStatus } = useComputerClient();
  useEffect(() => {
    if (connectionStatus !== "online") return detachRuntime();
    attachRuntime();
    const following = new AbortController();
    void subscribeEvents(
      getClient(),
      (event) => {
        if (CATALOG_EVENTS.has(event.type)) rereadCatalog();
      },
      { signal: following.signal, onError: () => {} },
    );
    return () => following.abort();
  }, [connectionStatus]);
  return null;
}
