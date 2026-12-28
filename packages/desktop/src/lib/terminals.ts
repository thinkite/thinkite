import { createAtom } from "@tanstack/store";
import { client } from "./client";
import { current } from "./computers";
import { server } from "./server";

// Each chat session's terminals, as tabs. The shells live in Thinkite's own
// server and end with the session, not with the window: a session's tabs
// are read from there the first time its panel opens. A shell starts once
// its tab is laid out, so that its first prompt fits.

export const MAX_TERMINALS = 8;

export interface TerminalTab {
  /** Labels the tab. */
  n: number;
  /** The terminal on the server, once somebody asked for one. */
  id?: Promise<string>;
}

export interface Terminals {
  /** Tab order. */
  open: readonly TerminalTab[];
  active: number;
}

export const terminals = createAtom<Record<string, Terminals>>({});

const persistentPty = client.raw.experimental.persistentPty;

function update(sessionID: string, next: (t: Terminals) => Terminals) {
  terminals.set((all) => {
    const current = all[sessionID];
    return current === undefined ? all : { ...all, [sessionID]: next(current) };
  });
}

/** Read a session's tabs, unless they are known; one tab if it has none. */
export async function loadTerminals(sessionID: string): Promise<void> {
  if (terminals.get()[sessionID] !== undefined) return;
  const found = await persistentPty.list({ sessionID });
  const open: TerminalTab[] = found.map(({ id }, i) => ({
    n: i + 1,
    id: Promise.resolve(id),
  }));
  if (open.length === 0) open.push({ n: 1 });
  terminals.set((all) =>
    all[sessionID] !== undefined
      ? all
      : { ...all, [sessionID]: { open, active: open.length } },
  );
}

/** The terminal of a tab. The first to ask starts its shell. */
export function terminalOf(
  sessionID: string,
  tab: TerminalTab,
  size: { cols: number; rows: number },
): Promise<string> {
  tab.id ??= persistentPty
    .create({ sessionID, args: [], title: `Terminal ${tab.n}`, env: {}, size })
    .then(({ id }) => id);
  return tab.id;
}

/** Where to connect to a terminal. The ticket in it works once: a page can't
 *  send a password along with a WebSocket. */
export async function terminalAddress(ptyID: string): Promise<string> {
  const { ticket } = await persistentPty.connectToken({
    ptyID,
    "x-opencode-ticket": "1",
  });
  const { url, password } = await server.address();
  const query = new URLSearchParams({ ticket });
  // The ticket is the other computer's; this Mac's server wants its own proof.
  if (current.id !== null)
    query.set("auth_token", btoa(`opencode:${password}`));
  return `${url.replace(/^http/, "ws")}${current.path}/api/experimental/persistent-pty/${ptyID}/connect?${query}`;
}

/** Open a new terminal after the others and switch to it. */
export function openTerminal(sessionID: string) {
  update(sessionID, (t) => {
    if (t.open.length >= MAX_TERMINALS) return t;
    const n = Math.max(0, ...t.open.map((tab) => tab.n)) + 1;
    return { open: [...t.open, { n }], active: n };
  });
}

export function selectTerminal(sessionID: string, n: number) {
  update(sessionID, (t) => ({ ...t, active: n }));
}

/** Drop a tab (its shell was ended or exited); the neighbour takes over. */
export function dropTerminal(sessionID: string, n: number) {
  update(sessionID, (t) => {
    const i = t.open.findIndex((tab) => tab.n === n);
    if (i === -1) return t;
    const open = t.open.filter((tab) => tab.n !== n);
    const active =
      t.active !== n ? t.active : (open[Math.min(i, open.length - 1)]?.n ?? 0);
    return { open, active };
  });
}

/** Close a tab and end its shell. */
export function closeTerminal(sessionID: string, tab: TerminalTab) {
  tab.id
    ?.then((ptyID) => persistentPty.remove({ ptyID }))
    // Never started, or ended by itself.
    .catch(() => {});
  dropTerminal(sessionID, tab.n);
}
