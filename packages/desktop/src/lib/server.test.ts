import { describe, expect, it } from "vite-plus/test";
import {
  createServerConnection,
  SERVER_URL,
  type ServerAddress,
} from "./server.ts";

const first = { url: "http://127.0.0.1:1111", password: "one" };
const second = { url: "http://127.0.0.1:2222", password: "two" };

/** A server that `state.at` says, and what it was asked. */
function setup() {
  const state = { at: first as ServerAddress, finds: 0, asked: [] as string[] };
  const { ask } = createServerConnection(
    async () => {
      state.finds++;
      return state.at;
    },
    (async (input: string, init: RequestInit) => {
      const { origin, pathname, search } = new URL(input);
      if (origin !== state.at.url) throw new TypeError("Failed to fetch");
      const password = atob(
        new Headers(init.headers).get("authorization")?.slice(6) ?? "",
      );
      state.asked.push(
        `${init.method ?? "GET"} ${pathname}${search} ${password} ${init.body ?? ""}`.trim(),
      );
      return new Response("ok");
    }) as typeof fetch,
  );
  return {
    state,
    ask: (path: string, init?: RequestInit) => ask(SERVER_URL + path, init),
  };
}

describe("createServerConnection", () => {
  it("asks where the server is once, and sends requests there", async () => {
    const { state, ask } = setup();
    await Promise.all([ask("/api/session?limit=1"), ask("/api/agent")]);
    await ask("/api/session/x/prompt", { method: "POST", body: "{}" });
    expect(state.finds).toBe(1);
    expect(state.asked).toEqual([
      "GET /api/session?limit=1 opencode:one",
      "GET /api/agent opencode:one",
      "POST /api/session/x/prompt opencode:one {}",
    ]);
  });

  it("asks again after a request failed", async () => {
    const { state, ask } = setup();
    await ask("/api/agent");
    state.at = second;
    await expect(ask("/api/agent")).rejects.toThrow("Failed to fetch");
    await ask("/api/agent");
    expect(state.asked.at(-1)).toBe("GET /api/agent opencode:two");
    expect(state.finds).toBe(2);
  });

  it("asks again when the event stream opens again", async () => {
    const { state, ask } = setup();
    await ask("/api/event");
    state.at = second;
    await ask("/api/event");
    await ask("/api/agent");
    expect(state.asked.slice(1)).toEqual([
      "GET /api/event opencode:two",
      "GET /api/agent opencode:two",
    ]);
  });

  it("can try again if the server could not be started", async () => {
    let fails = true;
    const { address } = createServerConnection(async () => {
      if (fails) throw new Error("no luck");
      return first;
    });
    await expect(address()).rejects.toThrow("no luck");
    fails = false;
    expect(await address()).toEqual(first);
  });
});
