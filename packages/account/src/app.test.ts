import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  COMPUTER_REGISTRATION_MAX_AGE_SECONDS,
  type ComputerKind,
  type ComputerList,
  type DeviceList,
  computerRegistrationMessage,
  type IssuedCredential,
} from "@thinkite/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { MAX_COMPUTERS_PER_ACCOUNT } from "./app.ts";
import { requestMessage } from "./device-key.ts";
import { CODES_PER_HOUR } from "./mailed-code.ts";
import { CREDENTIAL_TTL_SECONDS } from "./signing.ts";
import {
  freshIp,
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

/** A computer as the service sees one: a key pair, and the proof it
 *  signs to list itself. */
function makeComputer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  return {
    publicKey: key,
    /** What it signs a request with, once it is in an account. */
    signs(method: string, path: string, body = "", nowMs = Date.now()) {
      const issuedAt = Math.floor(nowMs / 1000);
      const message = requestMessage({
        method,
        path,
        body,
        publicKey: key,
        issuedAt,
      });
      const signature = sign(null, Buffer.from(message), privateKey);
      return `Thinkite ${key}.${issuedAt}.${signature.toString("base64url")}`;
    },
    registration(userId: string, name = "Studio Mac", nowMs = Date.now()) {
      const issuedAt = Math.floor(nowMs / 1000);
      const message = computerRegistrationMessage({
        userId,
        publicKey: key,
        issuedAt,
      });
      return {
        name,
        kind: "mini" as ComputerKind,
        issuedAt,
        signature: sign(null, Buffer.from(message), privateKey).toString(
          "base64url",
        ),
      };
    },
  };
}

const deviceKey = () => randomBytes(32).toString("base64url");

describe.skipIf(!TEST_DATABASE_URL)("account service", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());

  const listed = async (token: string) =>
    (
      (await (
        await service.request("/v1/computers", { token })
      ).json()) as ComputerList
    ).computers;

  const register = (
    token: string,
    userId: string,
    computer: ReturnType<typeof makeComputer>,
    name?: string,
  ) =>
    service.request(`/v1/computers/${computer.publicKey}`, {
      method: "PUT",
      token,
      body: computer.registration(userId, name),
    });

  describe("sign-in", () => {
    it("signs in with the emailed code, creating the account", async () => {
      const first = await service.signIn("new@example.com");
      const again = await service.signIn("new@example.com");
      expect(again.userId).toBe(first.userId);
      expect(again.token).not.toBe(first.token);

      const session = await service.request("/api/auth/get-session", {
        token: first.token,
      });
      const body = (await session.json()) as {
        user: { email: string; emailVerified: boolean };
      };
      expect(body.user).toMatchObject({
        email: "new@example.com",
        emailVerified: true,
      });
    });

    it("refuses a wrong code", async () => {
      await service.request("/api/auth/email-otp/send-verification-otp", {
        body: { email: "wrong@example.com", type: "sign-in" },
      });
      const right = service.sent.at(-1)!.otp;
      const res = await service.request("/api/auth/sign-in/email-otp", {
        body: {
          email: "wrong@example.com",
          otp: right === "000000" ? "111111" : "000000",
        },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("set-auth-token")).toBeNull();
    });

    it("stores the code hashed", async () => {
      await service.request("/api/auth/email-otp/send-verification-otp", {
        body: { email: "hashed@example.com", type: "sign-in" },
      });
      const { rows } = await service.pool.query<{ value: string }>(
        "select value from verification where identifier like '%hashed@example.com%'",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.value).not.toContain(service.sent.at(-1)!.otp);
    });

    it("sends codes for sign-in only", async () => {
      const before = service.sent.length;
      for (const type of ["email-verification", "forget-password"]) {
        // Whatever it answers, no email goes out for these.
        await service.request("/api/auth/email-otp/send-verification-otp", {
          body: { email: "new@example.com", type },
        });
      }
      for (const path of [
        "/api/auth/email-otp/request-password-reset",
        "/api/auth/email-otp/request-email-change",
        "/api/auth/email-otp/verify-email",
      ]) {
        const res = await service.request(path, {
          body: { email: "new@example.com", otp: "000000" },
        });
        expect(res.status).toBe(404);
      }
      expect(service.sent).toHaveLength(before);
    });

    it("has no password sign-in", async () => {
      const res = await service.request("/api/auth/sign-in/email", {
        body: { email: "new@example.com", password: "correct horse battery" },
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers.get("set-auth-token")).toBeNull();
    });

    it("limits how often one IP address asks, whatever the email", async () => {
      const ip = freshIp();
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await service.request(
          "/api/auth/email-otp/send-verification-otp",
          { ip, body: { email: `ip${i}@example.com`, type: "sign-in" } },
        );
        statuses.push(res.status);
      }
      expect(statuses).toEqual([200, 200, 200, 429, 429]);
    });

    it("limits how many codes go to one address, from wherever they are asked for", async () => {
      const ask = async (email: string) =>
        service.request("/api/auth/email-otp/send-verification-otp", {
          body: { email, type: "sign-in" },
        });
      for (let i = 0; i < CODES_PER_HOUR; i++)
        expect((await ask("target@example.com")).status).toBe(200);
      const last = service.sent.at(-1)!;
      const refused = await ask("Target@Example.com");
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ code: "TOO_MANY_MAILS" });
      // The last one is still good, and others are not in the way.
      expect(service.sent.at(-1)).toBe(last);
      const res = await service.request("/api/auth/sign-in/email-otp", {
        body: { email: last.email, otp: last.otp },
      });
      expect(res.status).toBe(200);
      expect((await ask("other-target@example.com")).status).toBe(200);
    });

    it("signs out", async () => {
      const { token } = await service.signIn("leaving@example.com");
      const out = await service.request("/api/auth/sign-out", {
        method: "POST",
        token,
      });
      expect(out.status).toBe(200);
      expect((await service.request("/v1/computers", { token })).status).toBe(
        401,
      );
    });
  });

  describe("without a session", () => {
    it("refuses every /v1 route", async () => {
      const key = makeComputer().publicKey;
      const attempts = [
        service.request("/v1/computers"),
        service.request(`/v1/computers/${key}`, { method: "PUT", body: {} }),
        service.request(`/v1/computers/${key}`, { method: "DELETE" }),
        service.request("/v1/credentials", {
          body: { host: key, client: key },
        }),
        service.request("/v1/computers", { token: "not-a-session-token" }),
      ];
      for (const res of await Promise.all(attempts)) {
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthenticated" });
      }
    });

    it("answers the health check", async () => {
      const res = await service.request("/health");
      expect(res.status).toBe(200);
    });
  });

  describe("computers", () => {
    it("lists a computer once it registers, and drops it when removed", async () => {
      const { token, userId } = await service.signIn("owner@example.com");
      const mac = makeComputer();
      expect(await listed(token)).toEqual([]);

      const res = await register(token, userId, mac);
      expect(res.status).toBe(200);
      expect(await listed(token)).toEqual([
        {
          publicKey: mac.publicKey,
          name: "Studio Mac",
          kind: "mini",
          color: 0,
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        },
      ]);

      const gone = await service.request(`/v1/computers/${mac.publicKey}`, {
        method: "DELETE",
        token,
      });
      expect(gone.status).toBe(204);
      expect(await listed(token)).toEqual([]);
      // Removing it again is not an error.
      const again = await service.request(`/v1/computers/${mac.publicKey}`, {
        method: "DELETE",
        token,
      });
      expect(again.status).toBe(204);
    });

    it("registering again keeps one entry and takes the new name", async () => {
      const { token, userId } = await service.signIn("rename@example.com");
      const mac = makeComputer();
      await register(token, userId, mac, "Old name");
      const first = (await listed(token))[0]!;
      await register(token, userId, mac, "  New name  ");
      expect(await listed(token)).toEqual([{ ...first, name: "New name" }]);
    });

    it("gives each computer the lowest color not taken, for good", async () => {
      const { token, userId } = await service.signIn("colors@example.com");
      const [a, b, c, d] = Array.from({ length: 4 }, makeComputer);
      const colors = async () =>
        Object.fromEntries(
          (await listed(token)).map((x) => [x.publicKey, x.color]),
        );
      for (const x of [a!, b!, c!]) await register(token, userId, x);
      expect(await colors()).toEqual({
        [a!.publicKey]: 0,
        [b!.publicKey]: 1,
        [c!.publicKey]: 2,
      });

      await service.request(`/v1/computers/${b!.publicKey}`, {
        method: "DELETE",
        token,
      });
      await register(token, userId, d!);
      await register(token, userId, c!, "Renamed");
      expect(await colors()).toEqual({
        [a!.publicKey]: 0,
        [d!.publicKey]: 1,
        [c!.publicKey]: 2,
      });
    });

    it("keeps each account's list to itself", async () => {
      const a = await service.signIn("alice@example.com");
      const b = await service.signIn("bob@example.com");
      const mac = makeComputer();
      await register(a.token, a.userId, mac);

      expect(await listed(b.token)).toEqual([]);
      // Bob removing "it" touches nothing of Alice's.
      await service.request(`/v1/computers/${mac.publicKey}`, {
        method: "DELETE",
        token: b.token,
      });
      expect(await listed(a.token)).toHaveLength(1);
    });

    it("takes a computer out of its account when it gets into another", async () => {
      const a = await service.signIn("first-owner@example.com");
      const b = await service.signIn("second-owner@example.com");
      const mac = makeComputer();
      await register(a.token, a.userId, mac);
      expect((await register(b.token, b.userId, mac)).status).toBe(200);
      expect(await listed(a.token)).toEqual([]);
      expect(await listed(b.token)).toHaveLength(1);
    });

    it("refuses a registration the computer did not sign for this account", async () => {
      const a = await service.signIn("prover@example.com");
      const b = await service.signIn("replayer@example.com");
      const mac = makeComputer();
      const other = makeComputer();
      const put = (token: string, key: string, body: unknown) =>
        service.request(`/v1/computers/${key}`, { method: "PUT", token, body });
      const proof = mac.registration(a.userId);

      const refused = [
        // signed for Alice, presented by Bob
        await put(b.token, mac.publicKey, proof),
        // signed by one computer, presented for another key
        await put(a.token, other.publicKey, proof),
        // signature over a different time
        await put(a.token, mac.publicKey, {
          ...proof,
          issuedAt: proof.issuedAt + 1,
        }),
        // no signature worth the name
        await put(a.token, mac.publicKey, { ...proof, signature: "AAAA" }),
      ];
      for (const res of refused) {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_proof" });
      }
      expect(await listed(a.token)).toEqual([]);
      expect(await listed(b.token)).toEqual([]);
      // The untampered proof, from the right account, is accepted.
      expect((await put(a.token, mac.publicKey, proof)).status).toBe(200);
    });

    it("refuses a proof signed too long ago, or dated ahead", async () => {
      const { token, userId } = await service.signIn("stale@example.com");
      const mac = makeComputer();
      const edge = COMPUTER_REGISTRATION_MAX_AGE_SECONDS * 1000;
      const at = (offsetMs: number) =>
        service.request(`/v1/computers/${mac.publicKey}`, {
          method: "PUT",
          token,
          body: mac.registration(userId, "Mac", Date.now() + offsetMs),
        });
      expect((await at(-edge - 5_000)).status).toBe(400);
      expect((await at(edge + 5_000)).status).toBe(400);
      expect((await at(-edge + 5_000)).status).toBe(200);
    });

    it("refuses malformed registrations", async () => {
      const { token, userId } = await service.signIn("sloppy@example.com");
      const mac = makeComputer();
      const good = mac.registration(userId);
      const put = (key: string, body: unknown) =>
        service.request(`/v1/computers/${key}`, { method: "PUT", token, body });

      const refused = [
        await put("not-a-key", good),
        await put(mac.publicKey.slice(0, -1), good),
        await put(mac.publicKey, { ...good, name: "   " }),
        await put(mac.publicKey, { ...good, name: "x".repeat(101) }),
        await put(mac.publicKey, { ...good, kind: "toaster" }),
        await put(mac.publicKey, { ...good, issuedAt: "now" }),
        await put(mac.publicKey, { name: "Mac" }),
        await put(mac.publicKey, "not json"),
      ];
      for (const res of refused) {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_request" });
      }
    });

    it("stops at the per-account maximum, but still refreshes listed ones", async () => {
      const { token, userId } = await service.signIn("collector@example.com");
      const macs = Array.from({ length: MAX_COMPUTERS_PER_ACCOUNT }, () =>
        makeComputer(),
      );
      for (const mac of macs) {
        expect((await register(token, userId, mac)).status).toBe(200);
      }
      const extra = await register(token, userId, makeComputer());
      expect(extra.status).toBe(409);
      expect(await extra.json()).toEqual({ error: "too_many_computers" });
      expect((await register(token, userId, macs[0]!, "Renamed")).status).toBe(
        200,
      );
      expect(await listed(token)).toHaveLength(MAX_COMPUTERS_PER_ACCOUNT);
    });
  });

  describe("connect credentials", () => {
    const decode = (credential: string) =>
      JSON.parse(
        Buffer.from(credential.split(".")[1]!, "base64url").toString(),
      );

    it("issues one for a listed computer, naming the account, device and host", async () => {
      const { token, userId } = await service.signIn("phone@example.com");
      const mac = makeComputer();
      await register(token, userId, mac);
      const client = deviceKey();
      service.clock.now = 1_900_000_000_000;
      try {
        const res = await service.request("/v1/credentials", {
          token,
          body: { host: mac.publicKey, client },
        });
        expect(res.status).toBe(200);
        const issued = (await res.json()) as IssuedCredential;
        expect(decode(issued.credential)).toEqual({
          sub: userId,
          client,
          host: mac.publicKey,
          iat: 1_900_000_000,
          exp: 1_900_000_000 + CREDENTIAL_TTL_SECONDS,
        });
        expect(issued.expiresAt).toBe(1_900_000_000 + CREDENTIAL_TTL_SECONDS);
      } finally {
        service.clock.now = null;
      }
    });

    it("issues none for a computer the account does not list", async () => {
      const owner = await service.signIn("has-mac@example.com");
      const stranger = await service.signIn("no-mac@example.com");
      const mac = makeComputer();
      await register(owner.token, owner.userId, mac);

      const ask = (token: string) =>
        service.request("/v1/credentials", {
          token,
          body: { host: mac.publicKey, client: deviceKey() },
        });
      const res = await ask(stranger.token);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown_computer" });

      // Removed from the list: the owner gets no new credential either.
      await service.request(`/v1/computers/${mac.publicKey}`, {
        method: "DELETE",
        token: owner.token,
      });
      expect((await ask(owner.token)).status).toBe(404);
    });

    it("refuses keys that are not keys", async () => {
      const { token, userId } = await service.signIn("typo@example.com");
      const mac = makeComputer();
      await register(token, userId, mac);
      const bodies = [
        { host: mac.publicKey, client: "short" },
        { host: "short", client: deviceKey() },
        { host: mac.publicKey },
        "not json",
      ];
      for (const body of bodies) {
        const res = await service.request("/v1/credentials", { token, body });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_request" });
      }
    });
  });

  describe("devices", () => {
    const devices = async (token: string) =>
      (
        (await (
          await service.request("/v1/devices", { token })
        ).json()) as DeviceList
      ).devices;

    it("lists the account's own sessions, without their tokens", async () => {
      const mine = await service.signIn("devices@example.com");
      await service.signIn("someone-else@example.com");
      const other = await service.signIn("devices@example.com");
      // Better Auth's own list refuses a session older than a day.
      await service.pool.query(
        `update session set "createdAt" = now() - interval '30 days'
         where "userId" = $1`,
        [mine.userId],
      );
      const list = await devices(mine.token);
      expect(list).toHaveLength(2);
      expect(list.filter((d) => d.current)).toHaveLength(1);
      const text = JSON.stringify(list);
      for (const { token } of [mine, other])
        expect(text).not.toContain(token.split(".")[0]);
    });

    it("are forgotten once expired, at the next sign-in of anybody", async () => {
      const mine = await service.signIn("expired@example.com");
      const other = await service.signIn("not-expired@example.com");
      await service.pool.query(
        `update session set "expiresAt" = now() - interval '1 minute'
         where "userId" = $1`,
        [mine.userId],
      );
      await service.signIn("somebody@example.com");
      const { rows } = await service.pool.query<{ userId: string }>(
        `select "userId" from session where "userId" in ($1, $2)`,
        [mine.userId, other.userId],
      );
      expect(rows).toEqual([{ userId: other.userId }]);
    });

    it("signs one out, and only one of its own", async () => {
      const mine = await service.signIn("signout@example.com");
      const other = await service.signIn("signout@example.com");
      const stranger = await service.signIn("stranger@example.com");
      const target = (await devices(mine.token)).find((d) => !d.current)!;

      const remove = (token: string, id: string) =>
        service.request(`/v1/devices/${id}`, { method: "DELETE", token });
      expect((await remove(stranger.token, target.id)).status).toBe(204);
      expect(await devices(other.token)).toHaveLength(2);
      expect((await remove(mine.token, "not-an-id")).status).toBe(204);
      expect((await remove(mine.token, target.id)).status).toBe(204);
      expect(
        (await service.request("/v1/devices", { token: other.token })).status,
      ).toBe(401);
      expect(await devices(mine.token)).toHaveLength(1);
    });

    it("lets a computer speak for itself while it is in the account", async () => {
      const { token, userId } = await service.signIn("speaks@example.com");
      const [mac, box] = [makeComputer(), makeComputer()];
      const ask = (
        computer: typeof mac,
        method: string,
        path: string,
        authorization = computer.signs(method, path),
      ) =>
        service.app.request(`http://localhost:8787${path}`, {
          method,
          headers: { authorization },
        });
      expect((await ask(mac, "GET", "/v1/devices")).status).toBe(401);
      await register(token, userId, mac, "Mac");
      await register(token, userId, box, "Box");

      const res = await ask(mac, "GET", "/v1/devices");
      expect(await res.json()).toMatchObject({
        // In any order: the clocks of the service and the database differ.
        devices: expect.arrayContaining([
          expect.objectContaining({ id: box.publicKey, current: false }),
          expect.objectContaining({ id: mac.publicKey, current: true }),
          expect.objectContaining({ name: null, current: false }),
        ]),
      });
      // It gets into the others, but gets nobody else in.
      const enter = (client: string, host: string) => {
        const body = JSON.stringify({ client, host });
        return service.app.request("http://localhost:8787/v1/credentials", {
          method: "POST",
          headers: {
            authorization: mac.signs("POST", "/v1/credentials", body),
          },
          body,
        });
      };
      expect((await enter(mac.publicKey, box.publicKey)).status).toBe(200);
      expect((await enter(box.publicKey, mac.publicKey)).status).toBe(400);
      const stranger = makeComputer().publicKey;
      expect((await enter(mac.publicKey, stranger)).status).toBe(404);
      const wrong = [
        box.signs("GET", "/v1/devices").replace(box.publicKey, mac.publicKey),
        mac.signs("DELETE", "/v1/devices"),
        mac.signs("GET", "/v1/devices", "", Date.now() - 600_000),
        "Thinkite nonsense",
      ];
      for (const one of wrong)
        expect((await ask(mac, "GET", "/v1/devices", one)).status).toBe(401);

      const path = `/v1/devices/${box.publicKey}`;
      expect((await ask(mac, "DELETE", path)).status).toBe(204);
      expect((await ask(box, "GET", "/v1/devices")).status).toBe(401);
      expect(await listed(token)).toHaveLength(1);
    });
  });

  describe("a new sign-in", () => {
    const phone = "Thinkite/1.0.0 (iOS; Ann%E2%80%99s%20iPhone)";
    const setAddress = (token: string, address: string) =>
      service.request("/v1/push", {
        method: "PUT",
        token,
        body: { app: "dev.thinkite.ios", token: address },
      });

    it("is told to the devices that were there", async () => {
      const { pushed, gone } = service;
      const address = (digit: number) => String(digit).repeat(64);
      const first = await service.signIn("notice@example.com");
      expect((await setAddress(first.token, "nonsense")).status).toBe(400);
      expect((await setAddress(first.token, address(0))).status).toBe(204);
      // An app that gets another address has only that.
      await setAddress(first.token, address(1));

      const second = await service.signIn("notice@example.com", phone);
      await expect.poll(() => pushed.length).toBe(1);
      expect(pushed[0]!.push.text).toContain("Ann’s iPhone");
      expect(pushed[0]).toMatchObject({
        to: { app: "dev.thinkite.ios", token: address(1) },
        push: { data: { kind: "sign-in" } },
      });

      // One that is signed out hears nothing more, nor one without the app.
      await setAddress(second.token, address(2));
      await service.request("/api/auth/sign-out", {
        method: "POST",
        token: first.token,
      });
      gone.add(address(2));
      await service.signIn("notice@example.com");
      await expect.poll(() => pushed.length).toBe(2);
      expect(pushed[1]!.to.token).toBe(address(2));
      await expect
        .poll(async () => {
          const query = "select 1 from push_address where token = $1";
          return (await service.pool.query(query, [address(2)])).rowCount;
        })
        .toBe(0);
    });
  });

  describe("deleting the account", () => {
    it("takes its sessions and listed computers with it", async () => {
      const { token, userId } = await service.signIn("goodbye@example.com");
      await register(token, userId, makeComputer());

      // Being signed in is not enough, nor is the code to sign in with.
      const old = await service.request("/api/auth/delete-user", {
        token,
        body: {},
      });
      expect(old.status).toBe(404);
      const remove = (code: string) =>
        service.request("/v1/account", {
          method: "DELETE",
          token,
          body: { code },
        });
      expect((await remove(service.sent.at(-1)!.otp)).status).toBe(400);
      const sent = await service.request("/v1/account/delete-code", {
        token,
        body: {},
      });
      expect(sent.status).toBe(200);
      const mail = service.sent.at(-1)!;
      expect(mail.purpose).toBe("delete-account");
      expect(
        (await remove(mail.otp === "000000" ? "1" : "000000")).status,
      ).toBe(400);
      expect((await remove(mail.otp)).status).toBe(204);

      const left = await service.pool.query<{
        users: number;
        computers: number;
        sessions: number;
      }>(
        `select (select count(*)::int from "user" where id = $1) as users,
                (select count(*)::int from computer where user_id = $1) as computers,
                (select count(*)::int from session where "userId" = $1) as sessions`,
        [userId],
      );
      expect(left.rows[0]).toEqual({ users: 0, computers: 0, sessions: 0 });
      expect((await service.request("/v1/computers", { token })).status).toBe(
        401,
      );
    });
  });
});

describe.skipIf(!TEST_DATABASE_URL)("the review account", () => {
  const review = { email: "review@example.com", code: "493817" };
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService({ reviewAccount: review });
  });
  afterAll(() => service?.close());

  const ask = (email: string) =>
    service.request("/api/auth/email-otp/send-verification-otp", {
      body: { email, type: "sign-in" },
    });
  const enter = (email: string, otp: string) =>
    service.request("/api/auth/sign-in/email-otp", { body: { email, otp } });

  it("signs in with its fixed code every time, and gets no email", async () => {
    for (const email of [review.email, "Review@Example.com"]) {
      expect((await ask(email)).status).toBe(200);
      const res = await enter(email, review.code);
      expect(res.status).toBe(200);
      expect(res.headers.get("set-auth-token")).toBeTruthy();
    }
    expect(service.sent).toHaveLength(0);
  });

  it("does not take the code before one is asked for, or after 3 wrong tries", async () => {
    expect((await enter(review.email, review.code)).status).toBe(400);
    await ask(review.email);
    for (let i = 0; i < 3; i++) await enter(review.email, "000000");
    expect((await enter(review.email, review.code)).status).not.toBe(200);
  });

  it("leaves everyone else on random codes by email", async () => {
    await ask("someone@example.com");
    const mail = service.sent.at(-1)!;
    expect(mail.email).toBe("someone@example.com");
    const other = mail.otp === review.code ? "000000" : review.code;
    expect((await enter("someone@example.com", other)).status).toBe(400);
    expect((await enter("someone@example.com", mail.otp)).status).toBe(200);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("when the email cannot be sent", () => {
  it("still answers, and the failure is not the client's to see", async () => {
    const service = await makeTestService({ failSending: true });
    try {
      const res = await service.request(
        "/api/auth/email-otp/send-verification-otp",
        { body: { email: "unlucky@example.com", type: "sign-in" } },
      );
      expect(res.status).toBe(200);
    } finally {
      await service.close();
    }
  });
});
