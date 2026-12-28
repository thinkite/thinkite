import { randomBytes } from "node:crypto";
import type { ComputerList, IssuedCredential } from "@thinkite/protocol";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { createSigner } from "./signing.ts";
import { letIn } from "./testing/box.ts";
import {
  makeDevice as bindDevice,
  SERVER,
  startComputer,
  type TestComputer,
} from "./testing/computer.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

/**
 * The service and Thinkite's server together, nothing stubbed between them:
 * a real sign-in, a computer that lists itself with its real key, a
 * credential issued over HTTP, and a real iroh handshake (offline) into a
 * server that trusts only this service. `THINKITE_SERVER` names its program.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // teardown best-effort
    }
  }
});

describe.skipIf(!TEST_DATABASE_URL || !SERVER)(
  "account service + server",
  () => {
    let service: TestService;
    let web: Awaited<ReturnType<TestService["listen"]>>;
    beforeAll(async () => {
      service = await makeTestService();
      web = await service.listen();
    });
    afterAll(async () => {
      web?.close();
      await service?.close();
    });

    async function makeHost(key = service.signer.publicKey, url = web.url) {
      const host = await startComputer(key, url);
      cleanups.push(host.stop);
      return host;
    }

    async function makeDevice() {
      const device = await bindDevice();
      cleanups.push(device.close);
      return device;
    }

    /** The computer is the first in the account, and lets in the devices. */
    async function switchOn(
      host: TestComputer,
      account: { userId: string; email: string },
      ...devices: Array<{ publicKey: string }>
    ) {
      const { status } = await host.signIn(await service.signIn(account.email));
      expect(status).toBe(200);
      expect(await host.remote("PUT")).toMatchObject({
        ownerID: account.userId,
        listening: true,
      });
      const next = letIn(
        host.read("circle.json"),
        account.userId,
        ...devices.map((device) => device.publicKey),
      );
      await service.pool.query(
        "update circle set version = $2, box = $3 where user_id = $1",
        [account.userId, next.version, next.box],
      );
      const synced = await host.ask("POST", "/experimental/circle/sync");
      expect(synced.status).toBe(200);
    }

    const askCredential = (token: string, host: string, client: string) =>
      service.request("/v1/credentials", { token, body: { host, client } });

    it("a signed-in device reaches the account's computer", async () => {
      const account = await service.signIn("owner@e2e.example");
      const host = await makeHost();
      const phone = await makeDevice();
      await switchOn(host, account, phone);

      const res = await askCredential(
        account.token,
        host.publicKey,
        phone.publicKey,
      );
      expect(res.status).toBe(200);
      const { credential } = (await res.json()) as IssuedCredential;

      const reply = await phone.hello(host.address(), credential);
      expect(reply.type).toBe("server_info");
    });

    it("a computer without a screen is added with a code, and leaves", async () => {
      const account = await service.signIn("headless@e2e.example");
      const host = await makeHost();
      const listed = async () => {
        const res = await service.request("/v1/computers", {
          token: account.token,
        });
        return ((await res.json()) as ComputerList).computers;
      };
      /** What it said by the end. */
      function run(command: string, ...rest: string[]) {
        const child = host.run(command, web.url, ...rest);
        const heard = { text: "" };
        const hear = (part: Buffer) => void (heard.text += part);
        child.stdout?.on("data", hear);
        child.stderr?.on("data", hear);
        const ended = new Promise<number | null>((done) =>
          child.once("exit", done),
        );
        return { heard, ended };
      }

      const login = run("login");
      const code = await vi.waitFor(() => {
        const found = /web\.example\/device\?code=([A-Z-]+)#\d{6}\s/.exec(
          login.heard.text,
        )?.[1];
        if (!found) throw new Error(`no code yet: ${login.heard.text}`);
        return found;
      }, 10_000);
      const allowed = await service.request(`/v1/pairings/${code}/allow`, {
        token: account.token,
        method: "POST",
      });
      expect(await allowed.json()).toEqual({ needsCode: false });
      expect(await login.ended, login.heard.text).toBe(0);
      expect(login.heard.text).toContain("headless@e2e.example");
      expect(await listed()).toMatchObject([
        { publicKey: host.publicKey, name: "Test Mac" },
      ]);

      const phone = await makeDevice();
      const res = await askCredential(
        account.token,
        host.publicKey,
        phone.publicKey,
      );
      const { credential } = (await res.json()) as IssuedCredential;
      const reply = await phone.hello(host.address(), credential);
      // It is the first that shares keys, and has not let the phone in.
      expect(reply).toMatchObject({ type: "error", reason: "not_let_in" });

      const logout = run("logout");
      expect(await logout.ended, logout.heard.text).toBe(0);
      expect(await listed()).toEqual([]);
      expect(await host.remote()).toMatchObject({
        ownerID: null,
        listening: false,
      });
    }, 30_000);

    it("a credential is useless from any other device", async () => {
      const account = await service.signIn("copied@e2e.example");
      const host = await makeHost();
      await switchOn(host, account);

      const phone = await makeDevice();
      const thief = await makeDevice();
      const res = await askCredential(
        account.token,
        host.publicKey,
        phone.publicKey,
      );
      const { credential } = (await res.json()) as IssuedCredential;

      const reply = await thief.hello(host.address(), credential);
      expect(reply).toMatchObject({
        type: "error",
        code: "unauthenticated",
        reason: "wrong_client",
      });
    });

    it("another account gets no credential for the computer", async () => {
      const owner = await service.signIn("mine@e2e.example");
      const other = await service.signIn("not-mine@e2e.example");
      const host = await makeHost();
      await switchOn(host, owner);

      const phone = await makeDevice();
      const res = await askCredential(
        other.token,
        host.publicKey,
        phone.publicKey,
      );
      expect(res.status).toBe(404);
    });

    it("an account the computer was once listed under is refused by the host", async () => {
      // The computer is in one account at a time. Even if the service still
      // issued a credential to `earlier`, the host refuses it.
      const earlier = await service.signIn("earlier@e2e.example");
      const current = await service.signIn("current@e2e.example");
      const host = await makeHost();
      await switchOn(host, earlier);
      await switchOn(host, current);

      const phone = await makeDevice();
      const res = await askCredential(
        earlier.token,
        host.publicKey,
        phone.publicKey,
      );
      expect(res.status).toBe(404);
      const { credential } = service.signer.mint(
        { sub: earlier.userId, client: phone.publicKey, host: host.publicKey },
        Date.now(),
      );

      const reply = await phone.hello(host.address(), credential);
      expect(reply).toMatchObject({
        type: "error",
        code: "unauthenticated",
        reason: "wrong_owner",
      });
    });

    it("removing the computer from the phone cuts off new credentials", async () => {
      const account = await service.signIn("remover@e2e.example");
      const host = await makeHost();
      await switchOn(host, account);
      const phone = await makeDevice();
      const key = host.publicKey;

      expect(
        (await askCredential(account.token, key, phone.publicKey)).status,
      ).toBe(200);
      const removed = await service.request(`/v1/computers/${key}`, {
        method: "DELETE",
        token: account.token,
      });
      expect(removed.status).toBe(204);
      expect(
        (await askCredential(account.token, key, phone.publicKey)).status,
      ).toBe(404);
    });

    it("a host that trusts a different service key refuses the credential", async () => {
      const account = await service.signIn("wrong-root@e2e.example");
      const other = createSigner(randomBytes(32).toString("base64url"));
      const host = await makeHost(other.publicKey);
      await switchOn(host, account);
      const phone = await makeDevice();
      const res = await askCredential(
        account.token,
        host.publicKey,
        phone.publicKey,
      );
      const { credential } = (await res.json()) as IssuedCredential;

      const reply = await phone.hello(host.address(), credential);
      expect(reply).toMatchObject({
        type: "error",
        code: "unauthenticated",
        reason: "bad_signature",
      });
    });
  },
);
