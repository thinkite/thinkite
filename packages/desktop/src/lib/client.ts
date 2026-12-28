import {
  createClient,
  createChatStore,
  type Client,
  subscribeEvents,
} from "@thinkite/client";
import { rereadAccount } from "./account";
import { invalidateCatalog, invalidateExtensions, queryClient } from "./query";
import { SERVER_URL, server } from "./server";
import { serverKeys } from "./servers";

// One client and one store serve the whole window.

export const client: Client = createClient({
  baseUrl: SERVER_URL,
  // The client never passes a `Request`.
  fetch: server.ask as typeof fetch,
});

export const chatStore = createChatStore({
  client: client,
  // A chat's subagents, opened in it, count too.
  keepTranscripts: 16,
});

/** Resolves once the session list is in; route loaders wait on it. */
export const chatsReady = chatStore.start();
// A failed first read shows up in `chatStore.status`; loaders see it too.
chatsReady.catch(() => {});

// Whenever the service's providers, accounts or models change, on the
// events opencode's own client re-reads them on, the catalog queries
// (the model picker, Settings › Models; lib/query) read again.
const CATALOG_EVENTS = new Set([
  "integration.updated",
  "provider.updated",
  "model.updated",
  "credential.updated",
  "credential.switched",
]);
// Settings › Extensions reads again when MCP servers connect or skills
// change.
const EXTENSION_EVENTS = new Set([
  "config.updated",
  "mcp.status.changed",
  "skill.updated",
]);
// The agent showed the user a server, one ended, or another server of ours
// took over, which knows none.
const SERVER_EVENTS = new Set(["server.updated", "server.connected"]);
// `thinkite login` ran in a terminal, or another device signed this Mac out.
const ACCOUNT_EVENTS = new Set(["account.updated", "server.connected"]);
// A second subscriber on the client's one shared event stream.
const catalogBus = new AbortController();
void subscribeEvents(
  client,
  (event) => {
    if (CATALOG_EVENTS.has(event.type)) void invalidateCatalog();
    if (EXTENSION_EVENTS.has(event.type)) void invalidateExtensions();
    if (ACCOUNT_EVENTS.has(event.type)) void rereadAccount();
    if (SERVER_EVENTS.has(event.type))
      void queryClient.invalidateQueries({ queryKey: serverKeys });
  },
  { signal: catalogBus.signal, onError: () => {} },
);

if (import.meta.hot) {
  // HMR hygiene: a hot-swapped module instance must not leave a zombie bus.
  import.meta.hot.dispose(() => {
    chatStore.stop();
    catalogBus.abort();
  });
}
