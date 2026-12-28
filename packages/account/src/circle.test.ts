import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { computerRegistrationMessage } from "@thinkite/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { ASK_TTL_SECONDS, type Circle, requestMessage } from "./circle.ts";
import {
  freshIp,
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

const BASE = "http://localhost:8787";
const random = () => randomBytes(32).toString("base64url");

describe.skipIf(!TEST_DATABASE_URL)("what devices share", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());

  function makeDevice(name = "Mac") {
    const { privateKey, publicKey: key } = generateKeyPairSync("ed25519");
    const publicKey = (key.export({ format: "jwk" }) as { x: string }).x;
    const signed = (message: string) =>
      sign(null, Buffer.from(message), privateKey).toString("base64url");
    const address = random();
    const self = {
      publicKey,
      address,
      /** A request that the device signs, or signs for something else. */
      async call(
        method: string,
        path: string,
        body?: unknown,
        as: { path?: string; body?: string; issuedAt?: number } = {},
      ) {
        const text = body === undefined ? "" : JSON.stringify(body);
        const now = service.clock.now ?? Date.now();
        const issuedAt = as.issuedAt ?? Math.floor(now / 1000);
        const signature = signed(
          requestMessage({
            method,
            path: as.path ?? path,
            body: as.body ?? text,
            publicKey,
            issuedAt,
          }),
        );
        return service.app.request(`${BASE}${path}`, {
          method,
          headers: {
            authorization: `Thinkite ${publicKey}.${issuedAt}.${signature}`,
            "x-forwarded-for": freshIp(),
          },
          ...(text && { body: text }),
        });
      },
      ask: (message = random()) =>
        self.call("POST", "/v1/circle/ask", {
          address,
          name,
          kind: "laptop",
          message,
        }),
      read: async (version = 0) =>
        (await (
          await self.call("GET", `/v1/circle/box?version=${version}`)
        ).json()) as Circle,
      write: (epoch: number, version: number, rest = {}) =>
        self.call("PUT", "/v1/circle/box", {
          epoch,
          version,
          box: `box ${version}`,
          ...rest,
        }),
      enter(account: { token: string; userId: string }, isTied?: boolean) {
        const issuedAt = Math.floor(Date.now() / 1000);
        const proof = { userId: account.userId, publicKey, issuedAt };
        return service.request(`/v1/devices/${publicKey}`, {
          method: "PUT",
          token: account.token,
          body: {
            address,
            name,
            kind: "laptop",
            issuedAt,
            signature: signed(computerRegistrationMessage(proof)),
            isTied,
          },
        });
      },
      /** Remote control goes on. */
      list(userId: string) {
        const issuedAt = Math.floor(Date.now() / 1000);
        const proof = { userId, publicKey, issuedAt };
        const signature = signed(computerRegistrationMessage(proof));
        const body = { name, kind: "laptop", issuedAt, signature };
        return self.call("PUT", `/v1/computers/${publicKey}`, body);
      },
    };
    return self;
  }

  async function makeAccount(email: string, ...names: string[]) {
    const account = await service.signIn(email);
    const devices = names.map(makeDevice);
    for (const device of devices) {
      const signedIn = await service.signIn(email);
      expect((await device.enter(signedIn)).status).toBe(204);
    }
    return { ...account, devices };
  }

  it("takes boxes one after another", async () => {
    const { devices } = await makeAccount("one@example.com", "a", "b");
    const [a, b] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    expect(await a.read()).toMatchObject({ epoch: 0, version: 0, box: null });
    expect((await a.write(1, 1)).status).toBe(204);
    // Both start at once, and one has to join the other.
    expect((await b.write(1, 1)).status).toBe(409);
    expect(await b.read()).toMatchObject({ version: 1, box: "box 1" });
    expect(await b.read(1)).toMatchObject({ version: 1, box: null });
    expect((await b.write(1, 2)).status).toBe(204);
    for (const [epoch, version] of [
      [1, 2],
      [1, 4],
      [3, 3],
      [0, 3],
    ] as const) {
      const { status } = await a.write(epoch, version);
      expect([400, 409], `${epoch} ${version}`).toContain(status);
    }
    expect(await a.read()).toMatchObject({ epoch: 1, version: 2 });
  });

  it("shows an account to its own devices only", async () => {
    const mine = await makeAccount("mine@example.com", "a");
    const other = await makeAccount("other@example.com", "b");
    const [a] = mine.devices as [ReturnType<typeof makeDevice>];
    const [b] = other.devices as [ReturnType<typeof makeDevice>];
    await a.write(1, 1);
    expect(await b.read()).toMatchObject({ version: 0, box: null });
    expect((await makeDevice().call("GET", "/v1/circle/box")).status).toBe(401);
    // A session alone is not a device.
    const bare = await service.request("/v1/circle/box", { token: mine.token });
    expect(bare.status).toBe(401);
    // Neither may b answer or remove what is not in its account.
    await a.ask("hello");
    const answer = { publicKey: a.publicKey, message: "hello", answer: "x" };
    expect((await b.call("POST", "/v1/circle/answer", answer)).status).toBe(
      404,
    );
    await b.write(1, 1);
    await b.write(2, 2, { removed: [a.publicKey] });
    expect((await a.read()).version).toBe(1);
  });

  it("believes only what was signed", async () => {
    const { devices } = await makeAccount("signed@example.com", "a");
    const [a] = devices as [ReturnType<typeof makeDevice>];
    const path = "/v1/circle/box?version=0";
    const now = Math.floor(Date.now() / 1000);
    for (const as of [
      { path: "/v1/circle/box?version=1" },
      { body: "other" },
      { issuedAt: now - 400 },
      { issuedAt: now + 400 },
      { issuedAt: Number.NaN },
    ]) {
      expect((await a.call("GET", path, undefined, as)).status).toBe(401);
    }
    expect((await a.call("GET", path)).status).toBe(200);
  });

  it("passes on one answer for each time a device asks", async () => {
    const { devices } = await makeAccount("ask@example.com", "old", "new");
    const [old, fresh] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    expect(await (await fresh.ask("first")).json()).toEqual({
      expiresIn: ASK_TTL_SECONDS,
    });
    expect((await old.read()).waiting).toEqual([
      {
        publicKey: fresh.publicKey,
        address: fresh.address,
        name: "new",
        kind: "laptop",
        message: "first",
      },
    ]);
    expect((await fresh.read()).waiting).toEqual([]);
    const answer = (message: string, text: string) =>
      old.call("POST", "/v1/circle/answer", {
        publicKey: fresh.publicKey,
        message,
        answer: text,
      });
    expect((await answer("another", "x")).status).toBe(404);
    expect((await answer("first", "one")).status).toBe(204);
    expect((await answer("first", "two")).status).toBe(404);
    const hear = async () => (await fresh.call("GET", "/v1/circle/ask")).json();
    expect(await hear()).toEqual({ answer: "one" });
    expect((await old.read()).waiting).toEqual([]);
    // It did not fit.
    await fresh.ask("second");
    expect(await hear()).toEqual({ answer: null });
    expect((await answer("first", "late")).status).toBe(404);
    service.clock.now = Date.now() + ASK_TTL_SECONDS * 1000 + 1;
    expect((await answer("second", "late")).status).toBe(404);
    expect((await fresh.call("GET", "/v1/circle/ask")).status).toBe(404);
    service.clock.now = null;
  });

  it("lets only devices of an account ask, and turns out one that is not known", async () => {
    expect((await makeDevice().ask()).status).toBe(401);
    const { devices } = await makeAccount("refuse@example.com", "a", "thief");
    const { devices: others } = await makeAccount("nosy@example.com", "b");
    const [a, thief] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    const refuse = (by: typeof a) =>
      by.call("DELETE", `/v1/devices/${thief.publicKey}`);
    expect((await thief.ask()).status).toBe(200);
    // Not from another account.
    await refuse(others[0]!);
    expect((await a.read()).waiting).toHaveLength(1);
    expect((await refuse(a)).status).toBe(204);
    expect((await a.read()).waiting).toEqual([]);
    expect((await thief.ask()).status).toBe(401);
  });

  it("keep a computer without its session, which manages the account by its key", async () => {
    const { userId, token } = await service.signIn("key@example.com");
    const mac = makeDevice("mac");
    const once = await service.signIn("key@example.com");
    expect((await mac.enter(once, false)).status).toBe(204);
    await service.request("/api/auth/sign-out", {
      method: "POST",
      token: once.token,
      body: {},
    });
    expect((await mac.list(userId)).status).toBe(200);
    const devices = async () =>
      (
        (await (await mac.call("GET", "/v1/devices")).json()) as {
          devices: { id: string; name: string | null; current: boolean }[];
        }
      ).devices;
    expect(await devices()).toMatchObject([
      { id: mac.publicKey, name: "mac", current: true },
      { current: false },
    ]);
    const [, phone] = await devices();
    await mac.call("DELETE", `/v1/devices/${phone!.id}`);
    expect(await devices()).toHaveLength(1);
    expect((await service.request("/v1/computers", { token })).status).toBe(
      401,
    );
    // Not what needs a person, and not without the key.
    expect(
      (await mac.call("POST", "/v1/credentials", { host: "", client: "" }))
        .status,
    ).toBe(401);
    expect((await makeDevice().call("GET", "/v1/devices")).status).toBe(401);

    // In another account it is on no list of the first one any more.
    const other = await service.signIn("other-key@example.com");
    await mac.enter(other, false);
    const again = await service.signIn("key@example.com");
    const list = await service.request("/v1/computers", {
      token: again.token,
    });
    expect(await list.json()).toEqual({ computers: [] });
    await mac.list(other.userId);
    await mac.call("DELETE", "/v1/circle/device");
    const left = await service.request("/v1/computers", {
      token: other.token,
    });
    expect(await left.json()).toEqual({ computers: [] });
    expect((await mac.call("GET", "/v1/devices")).status).toBe(401);
  });

  it("signs out a device that is removed, and gives the others a letter", async () => {
    const { devices } = await makeAccount("gone@example.com", "a", "b", "c");
    const [a, b, c] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    await a.write(1, 1);
    await a.write(2, 2, {
      letters: { [b.publicKey]: "for b" },
      removed: [c.publicKey],
    });
    expect((await b.read()).letter).toEqual({
      from: a.publicKey,
      text: "for b",
    });
    expect((await c.call("GET", "/v1/circle/box")).status).toBe(401);
    // Somebody starts over: the old letter opens nothing any more.
    await a.write(3, 3);
    expect((await b.read()).letter).toBeNull();
  });

  it("forgets a device when its sign-in ends", async () => {
    const account = await service.signIn("out@example.com");
    const device = makeDevice();
    await device.enter(account);
    expect((await device.read()).version).toBe(0);
    await service.request("/api/auth/sign-out", {
      token: account.token,
      body: {},
    });
    expect((await device.call("GET", "/v1/circle/box")).status).toBe(401);
  });

  it("takes a device only with its own key", async () => {
    const account = await service.signIn("proof@example.com");
    const other = await service.signIn("else@example.com");
    const device = makeDevice();
    const swapped = { token: other.token, userId: account.userId };
    expect((await device.enter(swapped)).status).toBe(400);
    expect((await device.call("GET", "/v1/circle/box")).status).toBe(401);
  });
});
