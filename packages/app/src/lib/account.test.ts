import { sha256 } from "@noble/hashes/sha2.js";
import type { Computer } from "@thinkite/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { createAccount, type Storage } from "./account";
import { bytesToBase64Url } from "./base64";

const SERVICE = "https://account.test";
const PHONE = "phone-key";

const computer = (name: string): Computer => ({
  publicKey: `key-${name}`,
  name,
  kind: "laptop",
  color: 0,
  createdAt: "2026-12-24T00:00:00.000Z",
});
const MINI = computer("mini");
const AIR = computer("air");

const b64 = (value: unknown) =>
  bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));

/** The account service, as far as a phone sees it. */
function makeService() {
  const service = {
    computers: [] as Computer[],
    online: true,
    /** Tokens that still work. */
    sessions: new Set<string>(),
    issued: 0,
    deleted: false,
    requests: [] as { path: string; init: RequestInit }[],
    fetch: (async (input: string, init: RequestInit = {}) => {
      const path = new URL(input).pathname;
      service.requests.push({ path, init });
      if (!service.online) throw new TypeError("network request failed");
      const headers = new Headers(init.headers);
      // What Better Auth does with a request that does not say where it
      // comes from.
      if (path.startsWith("/api/") && headers.get("origin") !== SERVICE)
        return Response.json({ code: "MISSING_ORIGIN" }, { status: 403 });
      const token = headers.get("authorization")?.slice("Bearer ".length);
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (path === "/api/auth/email-otp/send-verification-otp")
        return body.email.includes("@")
          ? Response.json({ success: true })
          : Response.json({ code: "INVALID_EMAIL" }, { status: 400 });
      if (path.startsWith("/api/auth/sign-in/")) {
        if (path.endsWith("/browser")) {
          const hash = bytesToBase64Url(
            sha256(new TextEncoder().encode(body.secret)),
          );
          if (body.code !== `code-for-${hash}`)
            return Response.json({ code: "INVALID_CODE" }, { status: 400 });
          body.email = "google@x.test";
        } else if (body.otp !== "123456")
          return Response.json({ code: "INVALID_OTP" }, { status: 400 });
        const next = `token-${service.sessions.size + 1}`;
        service.sessions.add(next);
        return Response.json(
          { user: { id: `user-${body.email}`, email: body.email } },
          { headers: { "set-auth-token": next } },
        );
      }
      if (token === undefined || !service.sessions.has(token))
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      if (path === "/api/auth/sign-out") {
        service.sessions.delete(token);
        return Response.json({ success: true });
      }
      if (path === "/v1/account/delete-code")
        return Response.json({ expiresIn: 600 });
      if (path === "/v1/account") {
        if (body.code !== "123456")
          return Response.json({ error: "wrong_code" }, { status: 400 });
        service.deleted = true;
        service.sessions.clear();
        return Response.json({ success: true });
      }
      if (path === "/v1/computers")
        return Response.json({ computers: service.computers });
      if (path.startsWith("/v1/devices/")) {
        const key = path.slice("/v1/devices/".length);
        service.computers = service.computers.filter(
          (c) => c.publicKey !== key,
        );
        return new Response(null, { status: 204 });
      }
      if (path === "/v1/credentials") {
        if (!service.computers.some((c) => c.publicKey === body.host))
          return Response.json({ error: "unknown_computer" }, { status: 404 });
        service.issued += 1;
        // Its clock is an hour off the phone's.
        const iat = 3600 + service.issued;
        return Response.json({
          credential: `h.${b64({ iat, exp: iat + 600 })}.s${service.issued}`,
          expiresAt: iat + 600,
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch,
  };
  return service;
}

function makeStorage() {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  } satisfies Storage & { values: Map<string, string> };
}

function make(
  service = makeService(),
  storage: Storage = makeStorage(),
  now?: () => number,
  browse: (url: string) => Promise<string | null> = async () => null,
) {
  return createAccount({
    serviceUrl: SERVICE,
    storage,
    appVersion: "0.5.1",
    appId: "dev.thinkite.ios",
    deviceName: "iPhone 18 Pro Max",
    platform: "iOS",
    appUrl: "thinkite://sign-in",
    browse,
    fetch: service.fetch,
    now,
  });
}

async function signedIn(computers: Computer[]) {
  const service = makeService();
  service.computers = computers;
  const storage = makeStorage();
  const account = make(service, storage);
  await account.load();
  await account.signIn("a@x.test", "123456");
  return { service, storage, account };
}

describe("signing in", () => {
  it("starts signed out", async () => {
    const account = make();
    expect(account.state.get().ready).toBe(false);
    await account.load();
    expect(account.state.get()).toMatchObject({ ready: true, user: null });
  });

  it("signs in with Google, in a browser that comes back", async () => {
    const service = makeService();
    service.computers = [MINI];
    let answer = (asked: URLSearchParams): Record<string, string> => ({
      code: `code-for-${asked.get("challenge")}`,
      state: asked.get("state")!,
    });
    const account = make(service, makeStorage(), undefined, async (url) => {
      const asked = new URL(url).searchParams;
      // Google puts the # there, and browsers keep it to the end.
      return `${asked.get("back")}?${new URLSearchParams(answer(asked))}#`;
    });
    const good = answer;
    // Somebody else's answer, one that the service does not take, and none.
    answer = (asked) => ({ ...good(asked), state: "other" });
    await expect(account.signInWith("google")).rejects.toThrow("sign in");
    answer = (asked) => ({ ...good(asked), code: "old" });
    await expect(account.signInWith("google")).rejects.toThrow("sign in");
    answer = (asked) => ({
      state: asked.get("state")!,
      error: "access_denied",
    });
    await account.signInWith("google");
    expect(account.state.get().user).toBeNull();

    answer = good;
    await account.signInWith("google");
    expect(account.state.get()).toMatchObject({
      user: { email: "google@x.test" },
      computers: [MINI],
    });
  });

  it("names the phone, and sends no cookies", async () => {
    const { service } = await signedIn([]);
    const { init } = service.requests[0]!;
    expect(new Headers(init.headers).get("user-agent")).toBe(
      "Thinkite/0.5.1 (iOS; iPhone%2018%20Pro%20Max)",
    );
    expect(init.credentials).toBe("omit");
  });

  it("says what is wrong with an address, a code, or the network", async () => {
    const service = makeService();
    const account = make(service);
    await expect(account.sendCode("nope")).rejects.toMatchObject({
      code: "invalid_email",
    });
    await expect(account.signIn("a@x.test", "000000")).rejects.toMatchObject({
      code: "invalid_code",
    });
    service.online = false;
    await expect(account.sendCode("a@x.test")).rejects.toMatchObject({
      code: "unreachable",
    });
    expect(account.state.get().user).toBeNull();
  });

  it("leaves the choice to the user, even of only one computer", async () => {
    const { account } = await signedIn([MINI]);
    expect(account.state.get()).toMatchObject({
      computers: [MINI],
      selected: null,
    });
  });

  it("survives a restart without the network, on the same computer", async () => {
    const { service, storage, account } = await signedIn([MINI, AIR]);
    await account.select(AIR.publicKey);
    service.online = false;
    const next = make(service, storage);
    await next.load();
    expect(next.state.get()).toMatchObject({
      ready: true,
      user: { email: "a@x.test" },
      selected: AIR,
    });
    await expect(next.refresh()).rejects.toMatchObject({ code: "unreachable" });
    expect(next.state.get().selected).toEqual(AIR);
  });

  it("does not take a keychain that is slow to open for signed out", async () => {
    vi.useFakeTimers();
    try {
      const { service, storage } = await signedIn([MINI]);
      let locked = true;
      const next = make(service, {
        ...storage,
        get: (key) =>
          locked ? Promise.reject(new Error("locked")) : storage.get(key),
      });
      const loading = next.load();
      await vi.advanceTimersByTimeAsync(600);
      expect(next.state.get().ready).toBe(false);
      locked = false;
      await vi.advanceTimersByTimeAsync(600);
      await loading;
      expect(next.state.get().user?.email).toBe("a@x.test");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("signing out", () => {
  it("leaves nothing on the phone, network or not", async () => {
    const { service, storage, account } = await signedIn([MINI]);
    service.online = false;
    await account.signOut();
    expect(account.state.get()).toMatchObject({
      user: null,
      computers: null,
      selected: null,
      notice: null,
    });
    expect(storage.values.size).toBe(0);
  });

  it("follows when the phone was signed out from another device", async () => {
    const { service, storage, account } = await signedIn([MINI]);
    service.sessions.clear();
    await expect(account.refresh()).rejects.toMatchObject({
      code: "signed_out",
    });
    expect(account.state.get()).toMatchObject({
      user: null,
      selected: null,
      notice: { type: "signed_out" },
    });
    expect(storage.values.size).toBe(0);
  });

  it("drops a list that arrives after it", async () => {
    const { account } = await signedIn([MINI]);
    const late = account.refresh();
    await account.signOut();
    await expect(late).rejects.toMatchObject({ code: "signed_out" });
    expect(account.state.get().computers).toBeNull();
  });
});

describe("the list of computers", () => {
  it("says which computer left, until it is back", async () => {
    const { service, account } = await signedIn([MINI, AIR]);
    await account.select(AIR.publicKey);
    service.computers = [MINI];
    await account.refresh();
    await account.refresh();
    expect(account.state.get()).toMatchObject({
      computers: [MINI],
      selected: null,
      notice: { type: "computer_gone", name: "air" },
    });
    service.computers = [MINI, AIR];
    await account.refresh();
    expect(account.state.get()).toMatchObject({ selected: null, notice: null });
  });

  it("asks whether the service is there without reading the list", async () => {
    const { service, account } = await signedIn([MINI]);
    service.requests.length = 0;
    await account.ping();
    expect(service.requests.map((r) => r.path)).toEqual(["/health"]);
    service.online = false;
    await expect(account.ping()).rejects.toMatchObject({ code: "unreachable" });
  });

  it("follows a computer's new name", async () => {
    const { service, account } = await signedIn([MINI]);
    await account.select(MINI.publicKey);
    service.computers = [{ ...MINI, name: "studio" }];
    await account.refresh();
    expect(account.state.get().selected?.name).toBe("studio");
  });

  it("removes one, and keeps it removed when an older list arrives", async () => {
    const service = makeService();
    service.computers = [MINI, AIR];
    // Holds back the answers to list reads until they are let go.
    let hold: Promise<void> | null = null;
    const account = make({
      ...service,
      fetch: (async (input: string, init: RequestInit) => {
        const res = await service.fetch(input, init);
        if (input.endsWith("/v1/computers") && hold !== null) await hold;
        return res;
      }) as unknown as typeof fetch,
    });
    await account.signIn("a@x.test", "123456");
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const older = account.refresh();
    await account.remove(MINI.publicKey);
    release();
    await older;
    expect(account.state.get().computers).toEqual([AIR]);
  });

  it("leaves the computer the user removes", async () => {
    const { service, account } = await signedIn([MINI]);
    await account.select(MINI.publicKey);
    await account.remove(MINI.publicKey);
    expect(service.computers).toEqual([]);
    expect(account.state.get()).toMatchObject({
      computers: [],
      selected: null,
      notice: null,
    });
  });
});

describe("credentials", () => {
  it("reuses one while it has time left, by the phone's own clock", async () => {
    const service = makeService();
    service.computers = [MINI];
    let now = 1_000_000;
    const account = make(service, makeStorage(), () => now);
    await account.signIn("a@x.test", "123456");
    const first = await account.credential(MINI.publicKey, PHONE);
    expect(first.lifetimeMs).toBe(600_000);
    now += 7 * 60_000;
    expect(await account.credential(MINI.publicKey, PHONE)).toBe(first);
    now += 2 * 60_000;
    expect(await account.credential(MINI.publicKey, PHONE)).not.toBe(first);
    expect(service.issued).toBe(2);
  });

  it("gets a new one when asked to, or when the last was refused", async () => {
    const { service, account } = await signedIn([MINI]);
    await account.credential(MINI.publicKey, PHONE);
    await account.credential(MINI.publicKey, PHONE, { fresh: true });
    expect(service.issued).toBe(2);
    account.dropCredential(MINI.publicKey);
    await account.credential(MINI.publicKey, PHONE);
    expect(service.issued).toBe(3);
  });

  it("finds out from a refusal that the computer left the list", async () => {
    const { service, account } = await signedIn([MINI]);
    await account.select(MINI.publicKey);
    service.computers = [];
    await expect(
      account.credential(MINI.publicKey, PHONE),
    ).rejects.toMatchObject({ code: "unknown_computer" });
    expect(account.state.get()).toMatchObject({
      selected: null,
      notice: { type: "computer_gone", name: "mini" },
    });
  });
});

describe("deleting the account", () => {
  it("needs a right code", async () => {
    const { service, account } = await signedIn([MINI]);
    await expect(account.deleteAccount("000000")).rejects.toMatchObject({
      code: "invalid_code",
    });
    expect(service.deleted).toBe(false);
    expect(account.state.get().user).not.toBeNull();
  });

  it("signs the phone out with it", async () => {
    const { service, storage, account } = await signedIn([MINI]);
    await account.deleteAccount("123456");
    expect(service.deleted).toBe(true);
    expect(account.state.get()).toMatchObject({ user: null, notice: null });
    expect(storage.values.size).toBe(0);
  });
});
