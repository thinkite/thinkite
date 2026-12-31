import { msg } from "@lingui/core/macro";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import type { SessionInfo } from "@thinkite/client";
import { useSession, useSessions } from "@thinkite/client/react";
import { useMemo, useState } from "react";
import { chatStore } from "./client";
import { current } from "./computers";
import { readFolder } from "./folders";

// The project a new chat is about: a folder. The last one chosen, else the
// latest chat's, else none: a chat without a project is in the home folder.

const KEY = ["thinkite:last-directory", current.id ?? []].flat().join(":");
const MAX_RECENT = 30;

function load(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** The user's home folder; null while it is read. */
export function useHome(): string | null {
  const { data } = useQuery({
    queryKey: ["home"],
    queryFn: async () => (await readFolder("~")).home,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data ?? null;
}

/** What a chat without a project shows in place of the project's name. */
export const NO_PROJECT = msg`No project`;

/** The folder's own name. */
export function projectName(directory: string): string {
  const path = directory.replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

function recentOf(
  sessions: readonly SessionInfo[],
  current: string | null,
  home: string | null,
): string[] {
  const out = new Set(current === null || current === home ? [] : [current]);
  for (const s of sessions) {
    if (out.size === MAX_RECENT) break;
    if (s.location.directory !== home) out.add(s.location.directory);
  }
  return [...out];
}

export function useProject() {
  const sessions = useSessions(chatStore);
  const [picked, setPicked] = useState(load);
  const home = useHome();
  const directory = picked ?? sessions[0]?.location.directory ?? home;
  const recent = useMemo(
    () => recentOf(sessions, directory, home),
    [sessions, directory, home],
  );
  const pick = (next: string) => {
    setPicked(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Private mode: the pick still holds for this run.
    }
  };
  return { directory, home, recent, pick };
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
