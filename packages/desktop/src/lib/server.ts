// The page talks to Thinkite's server directly. Where it listens and its
// password change with every start, so the main process tells (`/api/server`,
// which also starts it): once, and again whenever the connection was lost,
// because by then another one may have taken its place.

export interface ServerAddress {
  url: string;
  password: string;
}

/** Stands for whichever server runs; only the path of a request counts. */
export const SERVER_URL = "http://server";

export function createServerConnection(
  find: () => Promise<ServerAddress>,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
) {
  let known: Promise<ServerAddress> | null = null;

  function address(): Promise<ServerAddress> {
    if (known === null) {
      const found = find();
      known = found;
      found.catch(() => forget(found));
    }
    return known;
  }

  function forget(what: Promise<ServerAddress>) {
    if (known === what) known = null;
  }

  const ask = async (input: string | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(input);
    // The event stream opens at the start and after it broke off.
    if (pathname.endsWith("/api/event")) known = null;
    const at = address();
    const { url, password } = await at;
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Basic ${btoa(`opencode:${password}`)}`);
    try {
      return await fetchImpl(url + pathname + search, { ...init, headers });
    } catch (error) {
      if (!init?.signal?.aborted) forget(at);
      throw error;
    }
  };

  return { address, ask };
}

export const server = createServerConnection(async () => {
  const answer = await fetch("/api/server");
  if (!answer.ok) throw new Error(await answer.text());
  return (await answer.json()) as ServerAddress;
});
