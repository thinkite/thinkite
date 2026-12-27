/** React reads of an `ChatStore`, one per thing a view shows. */

import type { FormInfo, PermissionRequest } from "@opencode/client";
import { useSelector } from "@tanstack/react-store";
import type { SessionInfo, SessionMessageInfo } from "./client.ts";
import { formatModelRef } from "./model-ref.ts";
import type { ConnectionStatus, ChatStore, Paging } from "./store/store.ts";

const EMPTY: readonly never[] = [];
const COLD: Paging = {
  cursor: undefined,
  hydrated: false,
  loadingOlder: false,
};

/** Root sessions, most recent first. */
export function useSessions(store: ChatStore): readonly SessionInfo[] {
  return useSelector(store.rootSessions);
}

/** The last used model as a `providerID/modelID` ref, or null if none. */
export function useLastUsedModel(store: ChatStore): string | null {
  return useSelector(store.lastUsedModel, (m) =>
    m ? formatModelRef(m.providerID, m.id) : null,
  );
}

export function useSession(
  store: ChatStore,
  sessionID: string | null,
): SessionInfo | undefined {
  return useSelector(store.session.info, (all) =>
    sessionID ? all[sessionID] : undefined,
  );
}

/** Ids of the sessions with a turn in flight. */
export function useRunning(store: ChatStore): ReadonlySet<string> {
  return useSelector(store.running);
}

export function useIsRunning(
  store: ChatStore,
  sessionID: string | null,
): boolean {
  return useSelector(store.session.active, (all) =>
    sessionID ? all[sessionID] === "running" : false,
  );
}

/** One session's transcript, oldest first. Other sessions' changes do not re-render. */
export function useMessages(
  store: ChatStore,
  sessionID: string | null,
): readonly SessionMessageInfo[] {
  return useSelector(
    store.session.message,
    (all) => (sessionID ? all[sessionID] : undefined) ?? EMPTY,
  );
}

/** Ids of the messages waiting for the turn to end, in order. */
export function useQueued(
  store: ChatStore,
  sessionID: string | null,
): readonly string[] {
  return useSelector(
    store.session.queued,
    (all) => (sessionID ? all[sessionID] : undefined) ?? EMPTY,
  );
}

export function usePaging(store: ChatStore, sessionID: string | null): Paging {
  return useSelector(
    store.session.paging,
    (all) => (sessionID ? all[sessionID] : undefined) ?? COLD,
  );
}

/** Permission requests waiting in the session or its subagents. */
export function usePermissions(
  store: ChatStore,
  sessionID: string | null,
): readonly PermissionRequest[] {
  return useSelector(
    store.pending,
    (all) => (sessionID ? all[sessionID]?.permissions : undefined) ?? EMPTY,
  );
}

/** Questions waiting in the session or its subagents. */
export function useForms(
  store: ChatStore,
  sessionID: string | null,
): readonly FormInfo[] {
  return useSelector(
    store.pending,
    (all) => (sessionID ? all[sessionID]?.forms : undefined) ?? EMPTY,
  );
}

/** Root sessions with a permission request or question waiting. */
export function useWaiting(store: ChatStore): ReadonlySet<string> {
  return useSelector(store.waiting);
}

/** Sessions whose last turn failed. */
export function useFailed(store: ChatStore): Readonly<Record<string, true>> {
  return useSelector(store.session.failed);
}

/** Whether an answer to this permission request or form is on its way. */
export function useReplying(store: ChatStore, id: string): boolean {
  return useSelector(store.replying, (all) => all[id] === true);
}

/** Whether the store has read the session list and follows the bus. */
export function useConnectionStatus(store: ChatStore): ConnectionStatus {
  return useSelector(store.status, (s) => s.status);
}
