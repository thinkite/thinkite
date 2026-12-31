import { t } from "@lingui/core/macro";
import { useQuery } from "@tanstack/react-query";
import { current, portHere } from "./computers";
import { SERVER_URL } from "./server";

// The web pages and APIs that the agent shows to the user. It registers them
// with the server's `server` tool, by name and port; the page of one is
// `http://localhost:<port>/`, which opens in the session's browser.

export interface HostedServer {
  id: string;
  /** Unique in the folder. */
  name: string;
  port: number;
  directory: string;
  sessionID: string;
  /** "killed" is the user's stop button. */
  status: "running" | "exited" | "killed";
  /** Absent if somebody else started it: then it can't be stopped here. */
  command?: string;
  exit?: number;
}

const LIST = `${SERVER_URL}/api/experimental/server`;

/** The servers of all folders, in lib/query's cache. */
export const serverKeys = ["servers"] as const;

async function listServers(): Promise<HostedServer[]> {
  const res = await current.ask(LIST);
  if (!res.ok) throw new Error(await res.text());
  return ((await res.json()) as { data: HostedServer[] }).data;
}

/** The folder's servers. The list is read again on the bus's word (lib/oc). */
export function useServers(directory: string): HostedServer[] {
  const all = useQuery({ queryKey: serverKeys, queryFn: listServers });
  return all.data?.filter((e) => e.directory === directory) ?? [];
}

/** Stops it, or takes one off the list that has ended or that the agent
 *  didn't start. */
export async function endServer(id: string): Promise<void> {
  const res = await current.ask(`${LIST}/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await res.text());
}

export const isLive = (e: HostedServer) => e.status === "running";

export const pageOf = (e: HostedServer) => `http://localhost:${e.port}/`;

export function serverState(e: HostedServer): string {
  if (isLive(e)) return t`Running`;
  if (e.status === "killed") return t`Stopped`;
  return e.exit === undefined ? t`Exited` : t`Exited (${e.exit})`;
}

/** The port of a page on this Mac: loopback or `*.localhost`, where the
 *  servers' ports are. Undefined for any other host (a tunnel, a site). */
export function localPort(url: string): number | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host.startsWith("127.");
  if (!local) return undefined;
  return Number(u.port || (u.protocol === "https:" ? 443 : 80));
}

/** Opens a page in the user's browser, also one of another computer. */
export async function openInBrowser(href: string): Promise<void> {
  const url = new URL(href);
  const port = localPort(href);
  if (port !== undefined) url.port = String(await portHere(port));
  window.open(url, "_blank");
}

/** The running server that serves `href`, by its port. */
export function serverForLink(
  entries: readonly HostedServer[],
  href: string,
): HostedServer | undefined {
  const port = localPort(href);
  if (port === undefined) return undefined;
  return entries.find((e) => isLive(e) && e.port === port);
}

/** The ended server whose page a tab at `url` shows, when nothing live
 *  serves it now: the tab's "web stopped" strip. */
export function stoppedServerAt(
  entries: readonly HostedServer[],
  url: string,
): HostedServer | undefined {
  const port = localPort(url);
  if (port === undefined || serverForLink(entries, url)) return undefined;
  return entries.find((e) => !isLive(e) && e.port === port);
}
