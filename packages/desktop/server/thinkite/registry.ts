/**
 * Finds the server the user runs. It registers itself in
 * `<state>/thinkite/service.json` as `{ id, version, url, pid, password }`.
 * We never write that file. The registered `pid` must match `/api/info`,
 * otherwise the file is stale.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ServerRegistration {
  id: string;
  version: string;
  url: string;
  pid: number;
  password: string;
}

/** Address + Basic credentials of the server (proxy use only). */
export interface ServerConnection {
  baseUrl: string;
  username: string;
  password: string;
  /** Reported by `/api/info`. */
  version: string;
}

export function authorization(conn: ServerConnection): string {
  return `Basic ${Buffer.from(`${conn.username}:${conn.password}`).toString("base64")}`;
}

export interface DiscoveredServer extends ServerConnection {
  username: "opencode";
  pid: number;
}

/** The server only ever adds to its interface within a major version. An older
 *  one than the app's own is never found, since `thinkite start` replaces it. */
const NEWEST_MAJOR = 0;

/** Whether the server is too new for this app. */
export function isTooNew(version: string): boolean {
  return Number.parseInt(version, 10) > NEWEST_MAJOR;
}

/** Whether version `one` is newer than `other`, as the server's own `start`
 *  compares them: a release comes after its trials, `0.7.0-alpha.2` before
 *  `0.7.0`. */
export function isNewer(one: string, other: string): boolean {
  const parse = (version: string) => {
    const [numbers = "", ...trial] = (version.split("+")[0] ?? "").split("-");
    return { numbers, trial: trial.join("-") };
  };
  const [a, b] = [parse(one), parse(other)];
  const order = (x: string, y: string) =>
    x.localeCompare(y, "en", { numeric: true });
  const difference = order(a.numbers, b.numbers);
  if (difference !== 0) return difference > 0;
  if (!a.trial || !b.trial) return !a.trial && !!b.trial;
  return order(a.trial, b.trial) > 0;
}

export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "thinkite", "service.json");
}

export async function readRegistration(
  path = registryPath(),
): Promise<ServerRegistration | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Partial<ServerRegistration>;
    if (
      typeof parsed.url !== "string" ||
      typeof parsed.password !== "string" ||
      typeof parsed.pid !== "number"
    )
      return null;
    return {
      id: typeof parsed.id === "string" ? parsed.id : "",
      version: typeof parsed.version === "string" ? parsed.version : "",
      url: parsed.url.replace(/\/+$/, ""),
      pid: parsed.pid,
      password: parsed.password,
    };
  } catch {
    return null;
  }
}

/** Probe the registered service; null when absent, unhealthy or stale. */
export async function discoverServer(
  path = registryPath(),
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoveredServer | null> {
  const registration = await readRegistration(path);
  if (registration === null) return null;
  try {
    const res = await fetchImpl(`${registration.url}/api/info`, {
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const info = (await res.json()) as { version?: string; pid?: number };
    if (info.pid !== registration.pid) return null;
    return {
      baseUrl: registration.url,
      username: "opencode",
      password: registration.password,
      version: info.version ?? registration.version,
      pid: registration.pid,
    };
  } catch {
    return null;
  }
}

/**
 * Cached discovery for hot paths (the desktop proxy asks per request):
 * a healthy answer is reused for `ttlMs`, as long as the same server is
 * registered; a miss is retried on the next call. `onChange` fires when the discovered pid/version differs from the
 * last answer (service replaced by an upgrade).
 */
export function createServerDiscovery(
  options: {
    ttlMs?: number;
    path?: string;
    fetchImpl?: typeof fetch;
    onChange?: (next: DiscoveredServer | null) => void;
  } = {},
) {
  const ttlMs = options.ttlMs ?? 5000;
  let cached: DiscoveredServer | null = null;
  let cachedAt = 0;
  let inflight: Promise<DiscoveredServer | null> | null = null;
  return {
    async resolve(): Promise<DiscoveredServer | null> {
      if (cached !== null && Date.now() - cachedAt < ttlMs) {
        // Its file tells at once that another one has taken over.
        const now = await readRegistration(options.path);
        if (now?.pid === cached.pid) return cached;
      }
      if (inflight !== null) return inflight;
      inflight = (async () => {
        const next = await discoverServer(options.path, options.fetchImpl);
        if (
          next?.pid !== cached?.pid ||
          next?.version !== cached?.version ||
          next?.baseUrl !== cached?.baseUrl
        ) {
          options.onChange?.(next);
        }
        cached = next;
        cachedAt = Date.now();
        inflight = null;
        return next;
      })();
      return inflight;
    },
    /** Force a re-probe on the next call (keeps the last answer for
     *  change detection). */
    invalidate(): void {
      cachedAt = 0;
    },
  };
}
