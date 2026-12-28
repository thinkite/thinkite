import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { computerRegistrationMessage } from "@thinkite/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  ASK_TTL_SECONDS,
  type Circle,
  PASS_HEADER,
  requestMessage,
} from "./circle.ts";
import { MAILED_CODE_TTL_SECONDS } from "./mailed-code.ts";
import {
  freshIp,
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

const BASE = "http://localhost:8787";
const random = () => randomBytes(32).toString("base64url");
/** What a device with the key of this epoch shows. */
const passOf = (epoch: number) => `pass ${epoch}`;
const passHashOf = (epoch: number) =>
  createHash("sha256").update(passOf(epoch)).digest("base64url");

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
        as: {
          path?: string;
          body?: string;
          issuedAt?: number;
          pass?: string;
        } = {},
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
            ...(as.pass && { [PASS_HEADER]: as.pass }),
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
      read: async (version = 0, pass?: string) =>
        (await (
          await self.call(
            "GET",
            `/v1/circle/box?version=${version}`,
            undefined,
            pass ? { pass } : {},
          )
        ).json()) as Circle,
      /** With the pass of the box as it is, unless told otherwise. */
      write: async (epoch: number, version: number, rest = {}, pass?: string) =>
        self.call(
          "PUT",
          "/v1/circle/box",
          {
            epoch,
            version,
            passHash: passHashOf(epoch),
            box: `box ${version}`,
            ...rest,
          },
          { pass: pass ?? passOf((await self.read()).epoch) },
        ),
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
      /** It can be reached from here on. */
      list(userId: string, pass = passOf(1)) {
        const issuedAt = Math.floor(Date.now() / 1000);
        const proof = { userId, publicKey, issuedAt };
        const signature = signed(computerRegistrationMessage(proof));
        const body = { name, kind: "laptop", issuedAt, signature };
        return self.call("PUT", `/v1/computers/${publicKey}`, body, { pass });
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
    const answer = {
      publicKey: a.publicKey,
      message: "hello",
      answer: "x",
    };
    await b.write(1, 1);
    const as = { pass: passOf(1) };
    expect((await b.call("POST", "/v1/circle/answer", answer, as)).status).toBe(
      404,
    );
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
    await old.write(1, 1);
    expect(await (await fresh.ask("first")).json()).toEqual({
      expiresIn: ASK_TTL_SECONDS,
    });
    const waiting = async () => (await old.read(0, passOf(1))).waiting;
    expect(await waiting()).toEqual([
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
      old.call(
        "POST",
        "/v1/circle/answer",
        { publicKey: fresh.publicKey, message, answer: text },
        { pass: passOf(1) },
      );
    expect((await answer("another", "x")).status).toBe(404);
    expect((await answer("first", "one")).status).toBe(204);
    expect((await answer("first", "two")).status).toBe(404);
    const hear = async () => (await fresh.call("GET", "/v1/circle/ask")).json();
    expect(await hear()).toEqual({ answer: "one" });
    expect(await waiting()).toEqual([]);
    // It did not fit.
    await fresh.ask("second");
    expect(await hear()).toEqual({ answer: null });
    expect((await answer("first", "late")).status).toBe(404);
    service.clock.now = Date.now() + ASK_TTL_SECONDS * 1000 + 1;
    expect((await answer("second", "late")).status).toBe(404);
    expect((await fresh.call("GET", "/v1/circle/ask")).status).toBe(404);
    service.clock.now = null;
  });

  it("tells the others of a device that asks, once", async () => {
    const { devices } = await makeAccount("push@example.com", "a", "b", "new");
    const [a, b, fresh] = devices as Array<ReturnType<typeof makeDevice>>;
    const { pushed, gone } = service;
    const app = "dev.thinkite.ios";
    const tokenOf = (n: number) => String(n).repeat(64);
    const register = (device: typeof a, n: number, pass?: string) =>
      device!.call(
        "PUT",
        "/v1/circle/push",
        { app, token: tokenOf(n) },
        pass ? { pass } : {},
      );
    await a!.write(1, 1);
    expect((await register(a, 1, passOf(1))).status).toBe(204);
    expect((await register(b, 2, passOf(1))).status).toBe(204);
    // Who wants in is not for one that was not let in itself.
    expect((await register(fresh, 3)).status).toBe(403);
    gone.add(tokenOf(2));
    await fresh!.ask();
    await expect.poll(() => pushed.length).toBe(2);
    expect(pushed[0]).toMatchObject({
      to: { app },
      push: {
        text: "Enter the code shown on new.",
        data: { kind: "let-in", key: fresh!.publicKey, name: "new" },
      },
    });
    // After a wrong code it asks again.
    await fresh!.ask();
    service.clock.now = Date.now() + ASK_TTL_SECONDS * 1000 + 1;
    await fresh!.ask();
    service.clock.now = null;
    await expect.poll(() => pushed.length).toBe(3);
    expect(pushed[2]!.to.token).toBe(tokenOf(1));
  });

  it("lets only devices of an account ask, and turns out one that is not known", async () => {
    expect((await makeDevice().ask()).status).toBe(401);
    const { devices } = await makeAccount("refuse@example.com", "a", "thief");
    const { devices: others } = await makeAccount("nosy@example.com", "b");
    const [a, thief] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    await a.write(1, 1);
    await others[0]!.write(1, 1);
    const refuse = (by: typeof a) =>
      by.call("DELETE", `/v1/devices/${thief.publicKey}`, undefined, {
        pass: passOf(1),
      });
    expect((await thief.ask()).status).toBe(200);
    // Not from another account.
    await refuse(others[0]!);
    const waiting = async () => (await a.read(0, passOf(1))).waiting;
    expect(await waiting()).toHaveLength(1);
    expect((await refuse(a)).status).toBe(204);
    expect(await waiting()).toEqual([]);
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
    await mac.write(1, 1);
    const as = { pass: passOf(1) };
    expect((await mac.list(userId)).status).toBe(200);
    expect((await mac.read()).isListed).toBe(true);
    const devices = async () => {
      const res = await mac.call("GET", "/v1/devices", undefined, as);
      return (
        (await res.json()) as {
          devices: { id: string; name: string | null; current: boolean }[];
        }
      ).devices;
    };
    expect(await devices()).toMatchObject([
      { id: mac.publicKey, name: "mac", current: true },
      { current: false },
    ]);
    const [, phone] = await devices();
    await mac.call("DELETE", `/v1/devices/${phone!.id}`, undefined, as);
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
    await mac.write(1, 1);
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
    // The next key comes without a letter for b: the old one is worth nothing.
    await a.write(3, 3);
    expect((await b.read()).letter).toBeNull();
  });

  it("lets a device that is only signed in change nothing, and see nobody", async () => {
    const { userId, devices } = await makeAccount("only@example.com", "a", "b");
    const [a, b] = devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    await a.write(1, 1);
    await a.list(userId);
    await a.ask("hello");
    expect((await b.read()).waiting).toEqual([]);
    const answer = {
      publicKey: a.publicKey,
      message: "hello",
      answer: "x",
    };
    for (const pass of [undefined, passOf(0), passOf(2)]) {
      const as = pass ? { pass } : {};
      const tries = await Promise.all([
        b.write(1, 2, {}, pass ?? "nonsense"),
        b.write(2, 2, { removed: [a.publicKey] }, pass ?? "nonsense"),
        b.call("POST", "/v1/circle/answer", answer, as),
        b.call("DELETE", `/v1/devices/${a.publicKey}`, undefined, as),
        b.call("DELETE", `/v1/computers/${a.publicKey}`, undefined, as),
        b.list(userId, pass ?? "nonsense"),
        b.call("GET", "/v1/computers", undefined, as),
        b.call("GET", "/v1/devices", undefined, as),
      ]);
      expect(tries.map((one) => one.status)).toEqual(Array(8).fill(403));
    }
    // With the key it still speaks for itself only.
    const { privateKey, publicKey: key } = generateKeyPairSync("ed25519");
    const publicKey = (key.export({ format: "jwk" }) as { x: string }).x;
    const issuedAt = Math.floor(Date.now() / 1000);
    const proof = { userId, publicKey, issuedAt };
    const message = Buffer.from(computerRegistrationMessage(proof));
    const signature = sign(null, message, privateKey).toString("base64url");
    const made = await b.call(
      "PUT",
      `/v1/computers/${publicKey}`,
      { name: "MacBook Pro", kind: "laptop", issuedAt, signature },
      { pass: passOf(1) },
    );
    expect(made.status).toBe(403);
    expect(await a.read()).toMatchObject({ epoch: 1, version: 1 });
    expect((await b.call("DELETE", "/v1/circle/device")).status).toBe(204);
  });

  it("starts over with a code from the email, and signs everybody else out", async () => {
    const email = "over@example.com";
    const account = await makeAccount(email, "a", "b");
    const [a, b] = account.devices as [
      ReturnType<typeof makeDevice>,
      ReturnType<typeof makeDevice>,
    ];
    await a.write(1, 1);
    await a.list(account.userId);
    const send = () => b.call("POST", "/v1/circle/start-over", {});
    const codeOf = () => {
      const last = service.sent.findLast((one) => one.email === email)!;
      expect(last.purpose).toBe("start-over");
      return last.otp;
    };
    const startOver = async (code: string, epoch = 2, version = 2) => {
      const res = await b.write(epoch, version, { code });
      return res.status === 204 ? "done" : (await res.json()).error;
    };

    // The code to sign in with is another one.
    await service.request("/api/auth/email-otp/send-verification-otp", {
      body: { email, type: "sign-in" },
    });
    const other = service.sent.findLast((one) => one.email === email)!;
    expect(other.purpose).toBeUndefined();
    expect(await startOver(other.otp)).toBe("code_expired");

    expect((await send()).status).toBe(200);
    const code = codeOf();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++)
      expect(await startOver(wrong)).toBe("wrong_code");
    expect(await startOver(code)).toBe("too_many_attempts");

    // Only the last one counts, and not for ever.
    await send();
    const second = codeOf();
    await send();
    if (second !== codeOf()) expect(await startOver(second)).toBe("wrong_code");
    service.clock.now = Date.now() + MAILED_CODE_TTL_SECONDS * 1000 + 5_000;
    expect(await startOver(codeOf())).toBe("code_expired");
    service.clock.now = null;
    await send();
    await send();
    expect((await send()).status).toBe(429);
    expect((await a.read()).version).toBe(1);

    // It is a new key in any case.
    expect(await startOver(codeOf(), 1, 2)).toBe("outdated");
    expect(await startOver(codeOf())).toBe("done");
    expect(await b.read()).toMatchObject({ epoch: 2, version: 2 });
    expect((await a.call("GET", "/v1/circle/box")).status).toBe(401);
    const { token } = account;
    expect((await service.request("/v1/devices", { token })).status).toBe(401);
    const { computers } = await (
      await b.call("GET", "/v1/computers", undefined, { pass: passOf(2) })
    ).json();
    expect(computers).toEqual([]);
    // It is good for one time.
    expect(await startOver(codeOf(), 3, 3)).toBe("code_expired");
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
