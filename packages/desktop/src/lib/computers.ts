import { type Client, createClient } from "@thinkite/client";
import { createContext, useContext } from "react";
import { SERVER_URL, server } from "./server";

// The computers whose servers this window can ask: this Mac, and through its
// server the others in the account.

export interface Computer {
  /** Its public key; null for this Mac. */
  id: string | null;
  /** Where this Mac's server passes requests on to it. */
  path: string;
  /** Asks its server, whichever address the request names. */
  ask: typeof server.ask;
  client: Client;
}

function create(id: string | null): Computer {
  const path = id === null ? "" : `/api/experimental/computer/${id}`;
  const ask: Computer["ask"] = (input, init) => {
    const { pathname, search } = new URL(input);
    return server.ask(SERVER_URL + path + pathname + search, init);
  };
  // The client never passes a `Request`.
  const client = createClient({
    baseUrl: SERVER_URL,
    fetch: ask as typeof fetch,
  });
  return { id, path, ask, client };
}

const known = new Map<string | null, Computer>();

export function computerOf(id: string | null): Computer {
  const computer = known.get(id) ?? create(id);
  known.set(id, computer);
  return computer;
}

const KEY = "thinkite:computer";

function load(): { id: string; name: string } | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    return null;
  }
}

/** What the user picked, with its name for while it can't be asked. */
export const picked = load();

/** The computer that this window works on. */
export const current = computerOf(picked?.id ?? null);

/** Whether the window's computer is this Mac: only its folders open in the
 *  Mac's apps, and only its agent uses the browser beside a chat. */
export const isHere = current.id === null;

/** Works on another computer. The window starts afresh, so that nothing of
 *  the last one is left in it. */
export function switchTo(computer: typeof picked): void {
  if ((computer?.id ?? null) === current.id) return;
  if (computer === null) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, JSON.stringify(computer));
  location.assign("/");
}

/** The computer that a part of the page is about: this window's, but in
 *  Settings any of them. */
export const ComputerContext = createContext(current);
export const useComputer = () => useContext(ComputerContext);

/** The port of this Mac that leads to a port of another computer, which can
 *  be told to have the same number. */
export async function portHere(
  port: number,
  { id } = current,
  isSame = false,
): Promise<number> {
  if (id === null) return port;
  const path = `/api/experimental/remote/port/${id}/${port}?same=${isSame}`;
  const res = await server.ask(SERVER_URL + path, { method: "POST" });
  const told = (await res.json()) as { port: number; message: string };
  if (!res.ok) throw new Error(told.message);
  return told.port;
}
