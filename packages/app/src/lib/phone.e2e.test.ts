import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import * as ed25519 from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  makeDevice,
  SERVER,
  startComputer,
  type TestComputer,
} from "../../../account/src/testing/computer";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "../../../account/src/testing/service";
import { type Account, createAccount } from "./account";
import { bytesToBase64Url } from "./base64";

/**
 * The phone's account with the real service, real computers and the real
 * encryption. `CIRCLE_LINES` names the program that answers for the latter:
 * `cargo build -p circle-phone --example lines` in packages/server.
 */
const LINES = process.env.CIRCLE_LINES;

interface View {
  state: "signedOut" | "waiting" | "in";
  code: string | null;
  members: Array<{ publicKey: string; name: string }>;
  waiting: Array<{ publicKey: string; name: string }>;
}
/** Where the service believes to be. */
const BASE = "http://localhost:8787";
const CIRCLE = "/experimental/circle";

async function until<T>(what: string, look: () => T | Promise<T>) {
  for (const end = Date.now() + 25_000; Date.now() < end;) {
    const found = await look();
    if (found) return found as NonNullable<T>;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`waited in vain for ${what}`);
}

ed25519.hashes.sha512 = sha512;

describe.skipIf(!TEST_DATABASE_URL || !SERVER || !LINES)(
  "a phone and computers that share keys",
  { timeout: 60_000, concurrent: true },
  () => {
    let service: TestService;
    let real: { url: string; close(): void };
    const cleanups: Array<() => unknown> = [];
    beforeAll(async () => {
      service = await makeTestService();
      real = await service.listen();
    });
    afterAll(async () => {
      await Promise.all(cleanups.map((clean) => clean()));
      real?.close();
      await service?.close();
    });

    async function makePhone(name = "iPhone") {
      const child = spawn(LINES!, { stdio: ["pipe", "pipe", "inherit"] });
      cleanups.push(() => child.kill());
      const waiting: Array<(line: string) => void> = [];
      createInterface(child.stdout).on("line", (line) =>
        waiting.shift()!(line),
      );
      const seed = randomBytes(32);
      const publicKey = bytesToBase64Url(ed25519.getPublicKey(seed));
      const values = new Map<string, string>();
      let started = 0;
      /** The app that ran before is closed then. */
      const start = () => {
        const mine = ++started;
        return createAccount({
          serviceUrl: BASE,
          fetch: ((url: string, init?: RequestInit) =>
            mine === started
              ? fetch(url.replace(BASE, real.url), init)
              : new Promise(() => {})) as typeof fetch,
          storage: {
            get: async (key) => values.get(key) ?? null,
            set: async (key, value) => void values.set(key, value),
            delete: async (key) => void values.delete(key),
          },
          appVersion: "0.7.0",
          deviceName: name,
          platform: "iOS",
          device: async () => ({
            publicKeyB64: publicKey,
            privateKeySeed: seed,
            sign: async (bytes) => bytesToBase64Url(ed25519.sign(bytes, seed)),
          }),
          circle: (question) =>
            new Promise((done) => {
              waiting.push(done);
              child.stdin.write(`${question}\n`);
            }),
        });
      };
      return { publicKey, seed, values, account: start(), restart: start };
    }
    type Phone = Awaited<ReturnType<typeof makePhone>>;

    async function makeHost(name: string) {
      const host = await startComputer(
        service.signer.publicKey,
        real.url,
        name,
      );
      cleanups.push(host.stop);
      return host;
    }

    const mail = async (work: () => Promise<unknown>, email: string) => {
      await service.pool.query("delete from sent_mail where email = $1", [
        email,
      ]);
      await work();
      return service.sent.findLast((one) => one.email === email)!.otp;
    };
    const signIn = async (account: Account, email: string) =>
      account.signIn(email, await mail(() => account.sendCode(email), email));
    const codeOf = (account: Account) =>
      until("a code", () => account.state.get().joining?.code);
    const isIn = (account: Account) =>
      until("being let in", () => account.state.get().user !== null);

    const view = async (host: TestComputer) =>
      (await host.ask<View>("GET", CIRCLE)).body;
    const sync = (host: TestComputer) =>
      host.ask<View>("POST", `${CIRCLE}/sync`);
    const approve = (host: TestComputer, code: string) =>
      host.ask<{ kind?: string }>("POST", `${CIRCLE}/approve`, { code });
    const enter = async (host: TestComputer, email: string) => {
      const account = await service.signIn(email);
      expect((await host.signIn(account)).status).toBe(200);
      return account;
    };
    const share = async (host: TestComputer) => {
      const res = await host.ask("POST", `${CIRCLE}/provider`, {
        providers: ["openai"],
      });
      expect(res.status).toBe(200);
    };
    const addKey = (host: TestComputer, label: string) =>
      host.ask("POST", "/integration/openai/connect/key", {
        key: `sk-secret-${label}`,
        label,
      });
    const keys = async (host: TestComputer) => {
      const { body } = await host.ask<{
        data: { connections: Array<{ label: string }> };
      }>("GET", "/integration/openai");
      return body.data.connections.map((one) => one.label);
    };
    const dial = async (host: TestComputer, phone: Phone) => {
      const device = await makeDevice(phone.seed);
      try {
        const { credential } = await phone.account.credential(
          host.publicKey,
          phone.publicKey,
        );
        return await device.hello(host.address(), credential);
      } finally {
        await device.close();
      }
    };

    /** A Mac that the phone let in, or the other way round. */
    async function makePair(email: string) {
      const [phone, mac] = await Promise.all([makePhone(), makeHost("mac")]);
      await addKey(mac, "from the mac");
      await enter(mac, email);
      await share(mac);
      await mac.remote("PUT");
      await signIn(phone.account, email);
      const code = await codeOf(phone.account);
      expect((await approve(mac, code)).status).toBe(200);
      await isIn(phone.account);
      return { phone, mac };
    }

    it("let the phone in by its code, and into the computer", async () => {
      const email = "joins@example.com";
      const [phone, mac] = await Promise.all([makePhone(), makeHost("mac")]);
      await enter(mac, email);
      await mac.remote("PUT");
      await signIn(phone.account, email);
      const code = await codeOf(phone.account);
      expect(phone.account.state.get()).toMatchObject({
        user: null,
        computers: null,
        joining: { email },
      });
      const wrong = code === "000000" ? "111111" : "000000";
      expect((await approve(mac, wrong)).body.kind).toBe("wrong_code");
      expect(await codeOf(phone.account)).toBe(code);
      expect((await approve(mac, code)).status).toBe(200);
      await isIn(phone.account);
      expect(phone.account.state.get()).toMatchObject({
        user: { email },
        joining: null,
        selected: { publicKey: mac.publicKey },
      });
      expect(await dial(mac, phone)).toMatchObject({ type: "server_info" });
      // Also after the app was closed, and without a code.
      const next = phone.restart();
      await next.load();
      expect(next.state.get().user).toMatchObject({ email });
    });

    it("may start with the phone. The computers bring the keys", async () => {
      const email = "phone-first@example.com";
      const [phone, mac, second] = await Promise.all([
        makePhone(),
        makeHost("mac"),
        makeHost("second"),
      ]);
      await addKey(mac, "from the mac");
      await addKey(second, "from the second");
      await signIn(phone.account, email);
      expect(phone.account.state.get().user).toMatchObject({ email });
      for (const host of [mac, second]) {
        await enter(host, email);
        await phone.account.checkWaiting();
        const [asking] = phone.account.state.get().waiting;
        expect(asking).toMatchObject({ publicKey: host.publicKey });
        const { code } = await view(host);
        const wrong = code === "000000" ? "111111" : "000000";
        await expect(
          phone.account.letIn(host.publicKey, wrong),
        ).rejects.toMatchObject({ code: "wrong_code" });
        await phone.account.letIn(host.publicKey, code!);
        expect(phone.account.state.get().waiting).toEqual([]);
        await until("the computer to be in", async () => {
          return (await view(host)).state === "in";
        });
        if (host === mac) await share(mac);
        expect(await keys(host)).toEqual(["from the mac"]);
      }
    });

    it("know a phone that was let in on another computer", async () => {
      const { phone, mac } = await makePair("elsewhere@example.com");
      const other = await makeHost("other");
      await enter(other, "elsewhere@example.com");
      await phone.account.checkWaiting();
      await phone.account.letIn(other.publicKey, (await view(other)).code!);
      await other.remote("PUT");
      const second = await makePhone("second phone");
      await signIn(second.account, "elsewhere@example.com");
      expect((await approve(mac, await codeOf(second.account))).status).toBe(
        200,
      );
      await isIn(second.account);
      // The other one has not asked the service since.
      expect(await dial(other, second)).toMatchObject({ type: "server_info" });
    });

    it("follow when a device is taken out, on either side", async () => {
      const email = "removes@example.com";
      const { phone, mac } = await makePair(email);
      const other = await makeHost("other");
      await enter(other, email);
      await phone.account.checkWaiting();
      await phone.account.letIn(other.publicKey, (await view(other)).code!);
      // The Mac has yet to hear of the new one, which the phone let in and
      // which takes the phone out.
      await other.ask("DELETE", `${CIRCLE}/device/${phone.publicKey}`);
      await sync(mac);
      const names = (await view(mac)).members.map((one) => one.name);
      expect(names.sort()).toEqual(["mac", "other"]);
      await expect(phone.account.checkWaiting()).rejects.toMatchObject({
        code: "signed_out",
      });
      expect(phone.account.state.get()).toMatchObject({
        user: null,
        notice: { type: "signed_out" },
      });
      // It has to be let in again, and can then take out the others.
      await signIn(phone.account, email);
      expect((await approve(mac, await codeOf(phone.account))).status).toBe(
        200,
      );
      await isIn(phone.account);
      await phone.account.removeDevice({
        id: other.publicKey,
        publicKey: other.publicKey,
      });
      await sync(other);
      expect((await view(other)).state).toBe("signedOut");
      await sync(mac);
      expect((await view(mac)).state).toBe("in");
      expect(await keys(mac)).toEqual(["from the mac"]);
      const devices = await phone.account.devices();
      expect(devices.map((one) => [one.publicKey, one.isIn]).sort()).toEqual(
        [
          [mac.publicKey, true],
          [phone.publicKey, true],
        ].sort(),
      );
      expect(devices.find((one) => one.current)?.publicKey).toBe(
        phone.publicKey,
      );
    });

    it("learn a new key from a device that the phone let in or not", async () => {
      const email = "vouched@example.com";
      const { phone, mac } = await makePair(email);
      const [second, third] = await Promise.all([
        makeHost("second"),
        makeHost("third"),
      ]);
      // The phone sleeps while the Mac makes room for another, which takes
      // the Mac out.
      await enter(second, email);
      await approve(mac, (await view(second)).code!);
      await second.ask("DELETE", `${CIRCLE}/device/${mac.publicKey}`);
      await phone.account.checkWaiting();
      expect(phone.account.state.get().user).toMatchObject({ email });
      // The other way round: the phone lets one in that takes the phone out.
      await enter(third, email);
      await phone.account.checkWaiting();
      await phone.account.letIn(third.publicKey, (await view(third)).code!);
      await third.ask("DELETE", `${CIRCLE}/device/${phone.publicKey}`);
      await sync(second);
      expect((await view(second)).state).toBe("in");
    });

    it("let the phone come back without a code after signing out", async () => {
      const email = "back@example.com";
      const { phone } = await makePair(email);
      await phone.account.signOut();
      expect([...phone.values.keys()]).toEqual(["thinkite_circle_v1"]);
      await signIn(phone.account, email);
      expect(phone.account.state.get()).toMatchObject({
        user: { email },
        joining: null,
      });
    });

    it("go on asking after the app was closed", async () => {
      const email = "closed@example.com";
      const [phone, mac] = await Promise.all([makePhone(), makeHost("mac")]);
      await enter(mac, email);
      await signIn(phone.account, email);
      await codeOf(phone.account);
      const next = phone.restart();
      await next.load();
      expect(next.state.get()).toMatchObject({
        user: null,
        joining: { email, code: null },
      });
      await next.resume();
      expect((await approve(mac, await codeOf(next))).status).toBe(200);
      await isIn(next);
    });

    it("start over from the phone, with a code from the email", async () => {
      const email = "lost@example.com";
      const { mac } = await makePair(email);
      const phone = await makePhone("new phone");
      await signIn(phone.account, email);
      await codeOf(phone.account);
      const code = await mail(() => phone.account.sendStartOverCode(), email);
      await expect(
        phone.account.startOver(code === "000000" ? "111111" : "000000"),
      ).rejects.toMatchObject({ code: "invalid_code" });
      await phone.account.startOver(code);
      expect(phone.account.state.get()).toMatchObject({
        user: { email },
        joining: null,
        computers: [],
      });
      await sync(mac);
      expect((await view(mac)).state).toBe("signedOut");
      expect(await keys(mac)).toEqual(["from the mac"]);
    });

    it("take in a phone that signed in with an older app", async () => {
      const email = "older@example.com";
      const phone = await makePhone();
      const { token, userId } = await service.signIn(email);
      phone.values.set(
        "thinkite_account_v1",
        JSON.stringify({ token, userId, email }),
      );
      await phone.account.load();
      expect(phone.account.state.get().user).toMatchObject({ email });
      await phone.account.resume();
      expect(phone.account.state.get().user).toMatchObject({ email });
      const mac = await makeHost("mac");
      await enter(mac, email);
      expect((await view(mac)).state).toBe("waiting");
      await phone.account.resume();
      expect(phone.account.state.get().waiting).toHaveLength(1);
    });

    it("delete the account from the phone", async () => {
      const email = "gone@example.com";
      const { phone, mac } = await makePair(email);
      const code = await mail(() => phone.account.sendDeleteCode(), email);
      await phone.account.deleteAccount(code);
      expect(phone.account.state.get().user).toBeNull();
      expect(phone.values.get("thinkite_circle_v1")).toBe("{}");
      await sync(mac);
      expect((await view(mac)).state).toBe("signedOut");
    });
  },
);
