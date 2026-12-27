import { useParams } from "@tanstack/react-router";
import type { SessionInfo } from "@thinkite/client";
import { useSession, useSessions } from "@thinkite/client/react";
import { useMemo, useState } from "react";
import { chatStore } from "./client";

// The project a new chat is about: a folder. The last one chosen, else the
// latest chat's.

const KEY = "thinkite:last-directory";
const MAX_RECENT = 30;

function load(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** The folder's own name. */
export function projectName(directory: string): string {
  const path = directory.replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

function recentOf(
  sessions: readonly SessionInfo[],
  current: string | null,
): string[] {
  const out = new Set(current === null ? [] : [current]);
  for (const s of sessions) {
    if (out.size === MAX_RECENT) break;
    out.add(s.location.directory);
  }
  return [...out];
}

export function useProject() {
  const sessions = useSessions(chatStore);
  const [picked, setPicked] = useState(load);
  const directory = picked ?? sessions[0]?.location.directory ?? null;
  const recent = useMemo(
    () => recentOf(sessions, directory),
    [sessions, directory],
  );
  const pick = (next: string) => {
    setPicked(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Private mode: the pick still holds for this run.
    }
  };
  return { directory, recent, pick };
}

/** The system's own dialog; null when it is cancelled. */
export async function chooseFolder(): Promise<string | null> {
  const res = await fetch("/api/pick-directory");
  if (!res.ok)
    throw new Error(`Couldn't open the folder dialog (${res.status})`);
  const { canceled, path } = (await res.json()) as {
    canceled: boolean;
    path?: string;
  };
  return canceled ? null : (path ?? null);
}

/** The project of the chat on screen, else the one a new chat would have. */
export function useCurrentProject(): string | null {
  const sessionId = useParams({
    strict: false,
    select: (params) => params.sessionId,
  });
  const session = useSession(chatStore, sessionId ?? null);
  const { directory } = useProject();
  return session?.location.directory ?? directory;
}
