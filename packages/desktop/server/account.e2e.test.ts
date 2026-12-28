// The account module against the real account service and Thinkite's real
// server: sign-in, the computer list, devices. Needs the service's test
// database (packages/account, `bun run test:db`) and THINKITE_SERVER.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "vite-plus/test";
import { SERVER, startComputer } from "../../account/src/testing/computer.ts";
import {
  freshIp,
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "../../account/src/testing/service.ts";
import { type Account, createAccount } from "./account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe.skipIf(!TEST_DATABASE_URL || !SERVER)(
  "desktop account + service",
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

    /** A Mac with the app. The service's own e2e test covers a device that
     *  connects to one. */
    async function makeMac(name: string) {
      const home = mkdtempSync(join(tmpdir(), "desktop-account-e2e-"));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      const computer = await startComputer(service.signer.publicKey, web.url);
      cleanups.push(computer.stop);
      const account = createAccount({
        home,
        serviceUrl: "http://localhost:8787",
        host: computer.remoteControl,
        sharing: computer.sharing,
        vault: { seal: async (text) => text, open: async (sealed) => sealed },
        appVersion: "1.2.3",
        computerName: async () => name,
        computerKind: async () => "laptop",
        // Requests as Node really sends them (its fetch adds the mode on the
        // way out), plus the address the platform adds.
        fetch: (async (input: URL, init: RequestInit) => {
          const req = new Request(input, init);
          req.headers.set("sec-fetch-mode", "cors");
          req.headers.set("x-forwarded-for", freshIp());
          return service.app.request(req);
        }) as typeof fetch,
      });
      cleanups.push(() => account.stop());
      return { account, computer, publicKey: computer.publicKey };
    }

    async function signIn(account: Account, email: string) {
      await account.sendCode(email);
      const otp = service.sent.findLast((mail) => mail.email === email)?.otp;
      await account.signIn(email, otp ?? "");
    }

    async function listed(email: string) {
      const { token } = await service.signIn(email);
      const res = await service.request("/v1/computers", { token });
      return ((await res.json()) as { computers: { name: string }[] })
        .computers;
    }

    it("signs in, lists the Mac when switched on and unlists it when off", async () => {
      const { account, publicKey } = await makeMac("悦’s MacBook (Pro)");
      await signIn(account, "mac@x.example");
      expect(await account.status()).toMatchObject({
        user: { email: "mac@x.example" },
        remoteControl: { enabled: false },
      });

      await account.setRemoteControl(true);
      expect((await account.status()).remoteControl.enabled).toBe(true);
      expect(await listed("mac@x.example")).toMatchObject([
        { publicKey, name: "悦’s MacBook (Pro)", kind: "laptop", color: 0 },
      ]);

      await account.setRemoteControl(false);
      expect(await listed("mac@x.example")).toEqual([]);
    });

    it("says what is wrong with an address or a code", async () => {
      const { account } = await makeMac("Mac");
      await expect(account.sendCode("nonsense")).rejects.toMatchObject({
        code: "invalid_email",
      });
      await account.sendCode("codes@x.example");
      const right = service.sent.at(-1)?.otp;
      const wrong = right === "000000" ? "111111" : "000000";
      for (let i = 0; i < 3; i++)
        await expect(
          account.signIn("codes@x.example", wrong),
        ).rejects.toMatchObject({ code: "invalid_code" });
      await expect(
        account.signIn("codes@x.example", right ?? ""),
      ).rejects.toMatchObject({ code: "too_many_attempts" });
      expect((await account.status()).user).toBeNull();
    });

    it("signing out leaves the Mac listed, and signing in again turns it back on", async () => {
      const { account } = await makeMac("Mac");
      await signIn(account, "back@x.example");
      await account.setRemoteControl(true);
      await account.signOut();
      expect(await account.status()).toMatchObject({
        user: null,
        remoteControl: { enabled: false },
      });
      expect(await listed("back@x.example")).toHaveLength(1);

      await signIn(account, "back@x.example");
      expect((await account.status()).remoteControl.enabled).toBe(true);
    });

    it("turns off, and stays off, when removed from another device", async () => {
      const { account, publicKey } = await makeMac("Mac");
      await signIn(account, "gone@x.example");
      await account.setRemoteControl(true);
      const phone = await service.signIn("gone@x.example");
      await service.request(`/v1/computers/${publicKey}`, {
        method: "DELETE",
        token: phone.token,
      });
      await account.sync();
      await account.sync();
      expect(await account.status()).toMatchObject({
        user: { email: "gone@x.example" },
        remoteControl: { enabled: false },
        notice: "removed_elsewhere",
      });
    });

    it("lists devices by name and signs one out, which ends remote control there", async () => {
      const studio = await makeMac("Studio");
      const air = await makeMac("Air");
      await signIn(studio.account, "two@x.example");
      await studio.account.setRemoteControl(true);
      await signIn(air.account, "two@x.example");

      const devices = await air.account.devices();
      expect(devices).toMatchObject([
        { name: "Air", platform: "macOS", current: true },
        { name: "Studio", platform: "macOS", current: false },
      ]);

      await air.account.removeDevice(devices[1]!);
      expect(await air.account.devices()).toHaveLength(1);
      await studio.account.sync();
      expect(await studio.account.status()).toMatchObject({
        user: null,
        remoteControl: { enabled: false },
        notice: "signed_out_elsewhere",
      });
    });

    it("lets a second Mac in with the code it shows, and takes it out again", async () => {
      const old = await makeMac("Old");
      const fresh = await makeMac("Fresh");
      const addKey = (mac: typeof old, id: string) =>
        mac.computer.ask("POST", `/integration/${id}/connect/key`, {
          key: `made-up-${id}`,
          label: id,
        });
      await addKey(old, "openai");
      await addKey(fresh, "deepseek");
      await signIn(old.account, "keys@x.example");
      expect((await old.account.status()).sharing?.state).toBe("in");
      await signIn(fresh.account, "keys@x.example");
      const { user, sharing } = await fresh.account.status();
      expect(user).toBeNull();
      expect(sharing).toMatchObject({ state: "waiting" });
      const code = sharing!.code!;

      await old.account.check();
      const { waiting } = (await old.account.status()).sharing!;
      expect(waiting).toMatchObject([{ name: "Fresh" }]);
      expect(await old.account.devices()).toMatchObject([
        { name: "Fresh", isIn: false, current: false },
        { name: "Old", isIn: true, current: true },
      ]);
      const wrong = code === "000000" ? "111111" : "000000";
      const { publicKey } = waiting[0]!;
      await expect(old.account.approve(publicKey, wrong)).rejects.toMatchObject(
        { code: "wrong_code" },
      );
      await old.account.approve(publicKey, code);
      expect(await fresh.account.status()).toMatchObject({
        user: { email: "keys@x.example" },
        sharing: { state: "in", code: null },
      });
      await expect(old.account.approve(publicKey, code)).rejects.toMatchObject({
        code: "not_asking",
      });

      const devices = await old.account.devices();
      expect(devices).toMatchObject([
        { name: "Old", isIn: true },
        { name: "Fresh", isIn: true },
      ]);
      await old.account.removeDevice(devices[1]!);
      expect(await old.account.devices()).toHaveLength(1);
      await fresh.account.check();
      expect(await fresh.account.status()).toMatchObject({
        user: null,
        sharing: null,
        notice: "signed_out_elsewhere",
      });
    }, 60_000);
  },
);
