import { useSelector } from "@tanstack/react-store";
import {
  useSessions as useStoreSessions,
  useRunning,
  useWaiting,
} from "@thinkite/client/react";
import { useMemo } from "react";
import { chatStore } from "@/lib/client";
import { useComputerClient } from "@/lib/computer-client-context";

/** What a session list row shows. */
export interface SessionListRow {
  id: string;
  title: string;
  directory: string;
  updatedAt: number;
  running: boolean;
  /** A permission request or question waits on the user. */
  waiting: boolean;
}

/**
 * Flat list of sessions, most recently updated first — recency
 * wins, no project grouping per [[project_v0_session_list_design]].
 *
 * Backed by the client store (the `/api/session` list plus the shared
 * `/api/event` bus, both through the iroh HTTP tunnel), which only runs
 * while the computer connection is online (`RuntimeGate`). What was read stays
 * in `data` while the connection is away.
 */
export function useSessions(): {
  data: SessionListRow[];
  isLoading: boolean;
  isError: boolean;
} {
  const { connectionStatus } = useComputerClient();
  const online = connectionStatus === "online";
  const sessions = useStoreSessions(chatStore);
  const running = useRunning(chatStore);
  const waiting = useWaiting(chatStore);
  const status = useSelector(chatStore.status, (s) => s.status);
  const data = useMemo(
    () =>
      sessions.map((s) => ({
        id: s.id,
        title: s.title ?? "",
        directory: s.location.directory,
        updatedAt: s.time.updated,
        running: running.has(s.id),
        waiting: waiting.has(s.id),
      })),
    [sessions, running, waiting],
  );
  return {
    data,
    isLoading:
      online &&
      data.length === 0 &&
      (status === "idle" || status === "connecting"),
    isError: online && status === "error",
  };
}
