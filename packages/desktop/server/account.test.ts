// The account module against a stand-in service: what it stores, and what
// it does with remote control when the network or the other end misbehaves.
// account.e2e.test.ts runs it against the real service.

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  type Account,
  type AccountHost,
  type AccountOptions,
  createAccount,
} from "./account.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const KEY = "this-computer";

/** One account, one code, a list of computers, and a switch for the
 *  network. */
function makeService() {
  const service = {
    online: true,
    /** Tokens still good. */
    sessions: new Set<string>(),
    computers: new Set<string>(),
    fetch: (async (input: URL, init: RequestInit) => {
      const call = `${init.method} ${input.pathname}`;
      if (!service.online) throw new TypeError("fetch failed");
      const headers = new Headers(init.headers);
      const token = headers.get("authorization")?.replace("Bearer ", "") ?? "";
      if (call === "POST /api/auth/sign-in/email-otp") {
        const { email, otp } = JSON.parse(String(init.body));
        if (otp !== "123456")
          return Response.json({ code: "INVALID_OTP" }, { status: 400 });
        const next = randomUUID();
        service.sessions.add(next);
        return Response.json(
          { user: { id: `id-${email}`, email } },
          { headers: { "set-auth-token": next } },
        );
      }
      if (call === "POST /api/auth/sign-out") {
        service.sessions.delete(token);
        return Response.json({ success: true });
      }
      if (!service.sessions.has(token))
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      if (call === "GET /v1/computers")
        return Response.json({
          computers: [...service.computers].map((publicKey) => ({ publicKey })),
        });
      if (init.method === "PUT") service.computers.add(KEY);
      if (init.method === "DELETE") service.computers.delete(KEY);
      return Response.json({});
    }) as unknown as typeof fetch,
  };
  return service;
}

function makeHost() {
  let ownerId: string | null = null;
  const host: AccountHost = {
    publicKey: KEY,
    signRegistration: () => ({ issuedAt: 0, signature: "" }),
    authenticatedPeerCount: () => 0,
    remoteControl: {
      status: () => ({
        available: true,
        enabled: ownerId !== null,
        ownerId,
        listening: ownerId !== null,
      }),
      enable: async (id) => {
        ownerId = id;
      },
      disable: async () => {
        ownerId = null;
      },
    },
  };
  return host;
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "desktop-account-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function make(over: Partial<AccountOptions> = {}): Account {
  const account = createAccount({
    home: makeHome(),
    serviceUrl: "http://service.test",
    host: makeHost(),
    vault: {
      seal: async (text) => Buffer.from(text).toString("base64"),
      open: async (sealed) => Buffer.from(sealed, "base64").toString(),
    },
    appVersion: "0.0.0",
    computerName: async () => "Mac",
    computerKind: async () => "laptop",
    ...over,
  });
  cleanups.push(() => account.stop());
  return account;
}

const enabled = (account: Account) => account.status().remoteControl.enabled;

describe("the stored sign-in", () => {
  it("survives a restart, with the token sealed", async () => {
    const service = makeService();
    const home = makeHome();
    await make({ home, fetch: service.fetch }).signIn("a@x.test", "123456");
    const [token] = [...service.sessions];
    expect(readFileSync(join(home, "account.json"), "utf8")).not.toContain(
      token,
    );

    const next = make({ home, fetch: service.fetch });
    await next.start();
    expect(next.status().user).toEqual({ email: "a@x.test" });
  });

  it("counts as signed out when it cannot be opened, and lets nobody in", async () => {
    const service = makeService();
    const home = makeHome();
    const host = makeHost();
    await make({ home, host, fetch: service.fetch }).signIn(
      "a@x.test",
      "123456",
    );
    await host.remoteControl.enable("id-a@x.test"); // as the daemon resumes it

    const next = make({
      home,
      host,
      fetch: service.fetch,
      vault: {
        seal: async (text) => text,
        open: async () => {
          throw new Error("wrong key");
        },
      },
    });
    await next.start();
    expect(next.status()).toMatchObject({
      user: null,
      remoteControl: { enabled: false },
    });
  });

  it("is gone from the disk after signing out, network or not", async () => {
    const service = makeService();
    const home = makeHome();
    const account = make({ home, fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    service.online = false;
    await account.signOut();
    expect(account.status().user).toBeNull();
    expect(existsSync(join(home, "account.json"))).toBe(false);
  });
});

describe("remote control", () => {
  it("stays off when the service cannot be told", async () => {
    const service = makeService();
    const account = make({ fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    service.online = false;
    await expect(account.setRemoteControl(true)).rejects.toMatchObject({
      code: "unreachable",
    });
    expect(enabled(account)).toBe(false);
  });

  it("does not come on later when only the answer was lost", async () => {
    const service = makeService();
    const account = make({ fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    service.computers.add(KEY); // the service did list it
    service.online = false;
    await expect(account.setRemoteControl(true)).rejects.toThrow();
    service.online = true;
    await account.sync();
    expect(enabled(account)).toBe(false);
    expect(service.computers.size).toBe(0);
  });

  it("switches off at once offline, and unlists once back, even after a restart", async () => {
    const service = makeService();
    const home = makeHome();
    const host = makeHost();
    const account = make({ home, host, fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    await account.setRemoteControl(true);
    service.online = false;
    await account.setRemoteControl(false);
    expect(enabled(account)).toBe(false);
    expect(service.computers.size).toBe(1);

    service.online = true;
    const next = make({ home, host, fetch: service.fetch });
    await next.start();
    expect(enabled(next)).toBe(false);
    expect(service.computers.size).toBe(0);
  });

  it("keeps running through a check that cannot reach the service", async () => {
    const service = makeService();
    const account = make({ fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    await account.setRemoteControl(true);
    service.online = false;
    await account.sync();
    expect(enabled(account)).toBe(true);
    expect(account.status().notice).toBeNull();
  });

  it("does not wait for a slow check to switch off", async () => {
    const service = makeService();
    let hang = false;
    let started = () => {};
    const checking = new Promise<void>((resolve) => {
      started = resolve;
    });
    const account = make({
      fetch: ((input: URL, init: RequestInit) => {
        if (!hang || init.method !== "GET") return service.fetch(input, init);
        started();
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        });
      }) as typeof fetch,
    });
    await account.signIn("a@x.test", "123456");
    await account.setRemoteControl(true);
    hang = true;
    const check = account.sync();
    await checking;
    await account.setRemoteControl(false);
    await check;
    expect(enabled(account)).toBe(false);
  });

  it("is unavailable when another process runs the daemon", async () => {
    const service = makeService();
    const account = make({ host: null, fetch: service.fetch });
    await account.signIn("a@x.test", "123456");
    await expect(account.setRemoteControl(true)).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
