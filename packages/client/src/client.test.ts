/**
 * Client wrapper tests: Basic auth is derived from the password, and paging
 * arguments follow the server's "cursor xor order" rule.
 */

import { describe, expect, it } from "vite-plus/test";
import { createClient } from "./client.ts";

function capture(body: unknown = { data: [], cursor: {} }) {
  const calls: Array<{ url: string; auth: string | null; method: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      auth: headers.get("authorization"),
      method: init?.method ?? "GET",
    });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("oc client", () => {
  it("sends Basic auth", async () => {
    const { fetchImpl, calls } = capture({ version: "2.1.2" });
    const client = createClient({
      baseUrl: "http://localhost:5183",
      password: "pw",
      fetch: fetchImpl,
    });
    await client.info();
    expect(calls[0]?.url).toMatch(/^http:\/\/localhost:5183\/api\//);
    expect(calls[0]?.auth).toBe(`Basic ${btoa("opencode:pw")}`);
  });

  it("asks for desc order on the first page and only the cursor afterwards", async () => {
    const { fetchImpl, calls } = capture();
    const client = createClient({ baseUrl: "http://h", fetch: fetchImpl });
    await client.listMessages("ses_a", { limit: 20 });
    await client.listMessages("ses_a", { limit: 20, cursor: "c1" });
    await client.listSessions({ limit: 50 });
    const urls = calls.map((c) => new URL(c.url));
    expect(urls[0]?.pathname).toBe("/api/session/ses_a/message");
    expect(urls[0]?.searchParams.get("order")).toBe("desc");
    expect(urls[0]?.searchParams.get("cursor")).toBeNull();
    expect(urls[1]?.searchParams.get("cursor")).toBe("c1");
    expect(urls[1]?.searchParams.get("order")).toBeNull();
    expect(urls[2]?.pathname).toBe("/api/session");
    expect(urls[2]?.searchParams.get("limit")).toBe("50");
  });

  it("reads a file from the folder it lies in", async () => {
    const { fetchImpl, calls } = capture();
    const client = createClient({ baseUrl: "http://h", fetch: fetchImpl });
    await client.readFile("docs/a%20b.png", "/work");
    await client.readFile("/tmp/shots/图.png", "/work");
    const asked = calls.map(({ url }) => {
      const { pathname, searchParams } = new URL(url);
      return [decodeURI(pathname), searchParams.get("location[directory]")];
    });
    expect(asked).toEqual([
      ["/api/fs/read/docs/a b.png", "/work"],
      ["/api/fs/read/图.png", "/tmp/shots/"],
    ]);
  });

  it("maps active drains to a set of session ids", async () => {
    const { fetchImpl } = capture({ data: { ses_a: { type: "running" } } });
    const client = createClient({ baseUrl: "http://h", fetch: fetchImpl });
    expect(await client.activeSessionIDs()).toEqual(new Set(["ses_a"]));
  });
});
