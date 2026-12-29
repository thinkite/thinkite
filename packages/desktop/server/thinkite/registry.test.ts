import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createServerDiscovery,
  discoverServer,
  isNewer,
  isTooNew,
  readRegistration,
  registryPath,
} from "./registry.ts";

async function registration(overrides: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "thinkite-registry-"));
  const path = join(dir, "service.json");
  await writeFile(
    path,
    JSON.stringify({
      id: "svc",
      version: "0.1.2",
      url: "http://127.0.0.1:49374",
      pid: 42,
      password: "secret",
      ...overrides,
    }),
  );
  return path;
}

function fakeFetch(info: unknown, status = 200) {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      auth: headers.get("authorization") ?? undefined,
    });
    return new Response(JSON.stringify(info), { status });
  }) as typeof fetch;
  return { impl, calls };
}

describe("server discovery", () => {
  it("resolves the registry path under XDG_STATE_HOME", () => {
    expect(registryPath({ XDG_STATE_HOME: "/x/state" })).toBe(
      "/x/state/thinkite/service.json",
    );
  });

  it("reads a registration and rejects malformed files", async () => {
    expect(await readRegistration(await registration())).toMatchObject({
      url: "http://127.0.0.1:49374",
      pid: 42,
    });
    expect(
      await readRegistration(await registration({ password: undefined })),
    ).toBeNull();
    expect(await readRegistration("/nonexistent/service.json")).toBeNull();
  });

  it("accepts a service whose pid matches, with Basic auth on the probe", async () => {
    const path = await registration();
    const { impl, calls } = fakeFetch({ version: "0.1.2", pid: 42 });
    const found = await discoverServer(path, impl);
    expect(found).toMatchObject({
      baseUrl: "http://127.0.0.1:49374",
      username: "opencode",
      password: "secret",
      version: "0.1.2",
      pid: 42,
    });
    expect(calls[0]?.url).toBe("http://127.0.0.1:49374/api/info");
    expect(calls[0]?.auth).toBe(
      `Basic ${Buffer.from("opencode:secret").toString("base64")}`,
    );
  });

  it("treats a pid mismatch or a failed probe as stale", async () => {
    const path = await registration();
    expect(
      await discoverServer(path, fakeFetch({ version: "0.1.2", pid: 43 }).impl),
    ).toBeNull();
    expect(await discoverServer(path, fakeFetch({}, 503).impl)).toBeNull();
  });

  it("caches a hit for the ttl and reports replacements", async () => {
    const path = await registration();
    const { impl, calls } = fakeFetch({ version: "0.1.2", pid: 42 });
    const changes: Array<string | null> = [];
    const discovery = createServerDiscovery({
      path,
      fetchImpl: impl,
      ttlMs: 60_000,
      onChange: (n) => changes.push(n?.version ?? null),
    });
    await discovery.resolve();
    await discovery.resolve();
    expect(calls).toHaveLength(1);
    expect(changes).toEqual(["0.1.2"]);
    discovery.invalidate();
    await discovery.resolve();
    expect(calls).toHaveLength(2);
    expect(changes).toEqual(["0.1.2"]);
  });

  it("notices at once that another server has taken over", async () => {
    const path = await registration();
    const info = { version: "0.1.2", pid: 42 };
    const { impl } = fakeFetch(info);
    const discovery = createServerDiscovery({
      path,
      fetchImpl: impl,
      ttlMs: 60_000,
    });
    expect((await discovery.resolve())?.pid).toBe(42);
    await writeFile(
      path,
      JSON.stringify({ url: "http://127.0.0.1:1", pid: 43, password: "new" }),
    );
    info.pid = 43;
    expect(await discovery.resolve()).toMatchObject({
      pid: 43,
      baseUrl: "http://127.0.0.1:1",
      password: "new",
    });
  });
});

describe("isTooNew", () => {
  it("goes by the major version", () => {
    expect(isTooNew("0.1.0")).toBe(false);
    expect(isTooNew("0.99.3")).toBe(false);
    expect(isTooNew("1.0.0")).toBe(true);
    expect(isTooNew("10.2.0")).toBe(true);
  });
});

describe("isNewer", () => {
  it("compares numbers, not text, and puts a release after its trials", () => {
    expect(isNewer("0.10.0", "0.9.9")).toBe(true);
    expect(isNewer("0.9.9", "0.10.0")).toBe(false);
    expect(isNewer("0.2.0", "0.2.0")).toBe(false);
    expect(isNewer("0.2.0-dev+1", "0.2.0")).toBe(false);
    expect(isNewer("0.2.0", "")).toBe(true);
    expect(isNewer("0.7.0-alpha.10", "0.7.0-alpha.9")).toBe(true);
    expect(isNewer("0.7.0-alpha.1", "0.7.0-alpha.1")).toBe(false);
    expect(isNewer("0.7.0", "0.7.0-alpha.10")).toBe(true);
  });
});
