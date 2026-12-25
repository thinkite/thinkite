// The account module against the real account service and the daemon's real
// identity: sign-in, the computer list, devices. Needs the service's test
// database (packages/account, `bun run test:db`).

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
import {
  freshIp,
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "../../account/src/testing/service.ts";
import { signComputerRegistration } from "../../daemon/src/computer-registration.ts";
import { loadOrCreateIdentity } from "../../daemon/src/identity.ts";
import { type Account, createAccount } from "./account.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe.skipIf(!TEST_DATABASE_URL)("desktop account + service", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());

  /** A Mac with the app. The daemon's listener is only a flag here; the
   *  service's own e2e test covers a device connecting to a real one. */
  function makeMac(name: string) {
    const home = mkdtempSync(join(tmpdir(), "desktop-account-e2e-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const identity = loadOrCreateIdentity(home);
    let ownerId: string | null = null;
    const account = createAccount({
      home,
      serviceUrl: "http://localhost:8787",
      host: {
        publicKey: identity.publicKeyB64,
        signRegistration: (userId) =>
          signComputerRegistration(identity, userId),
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
      },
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
    return { account, publicKey: identity.publicKeyB64 };
  }

  async function signIn(account: Account, email: string) {
    await account.sendCode(email);
    const otp = service.sent.findLast((mail) => mail.email === email)?.otp;
    await account.signIn(email, otp ?? "");
  }

  async function listed(email: string) {
    const { token } = await service.signIn(email);
    const res = await service.request("/v1/computers", { token });
    return ((await res.json()) as { computers: { name: string }[] }).computers;
  }

  it("signs in, lists the Mac when switched on and unlists it when off", async () => {
    const { account, publicKey } = makeMac("悦’s MacBook (Pro)");
    await signIn(account, "mac@x.example");
    expect(account.status()).toMatchObject({
      user: { email: "mac@x.example" },
      remoteControl: { enabled: false },
    });

    await account.setRemoteControl(true);
    expect(account.status().remoteControl.enabled).toBe(true);
    expect(await listed("mac@x.example")).toMatchObject([
      { publicKey, name: "悦’s MacBook (Pro)", kind: "laptop", color: 0 },
    ]);

    await account.setRemoteControl(false);
    expect(await listed("mac@x.example")).toEqual([]);
  });

  it("says what is wrong with an address or a code", async () => {
    const { account } = makeMac("Mac");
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
    expect(account.status().user).toBeNull();
  });

  it("signing out leaves the Mac listed, and signing in again turns it back on", async () => {
    const { account } = makeMac("Mac");
    await signIn(account, "back@x.example");
    await account.setRemoteControl(true);
    await account.signOut();
    expect(account.status()).toMatchObject({
      user: null,
      remoteControl: { enabled: false },
    });
    expect(await listed("back@x.example")).toHaveLength(1);

    await signIn(account, "back@x.example");
    expect(account.status().remoteControl.enabled).toBe(true);
  });

  it("turns off, and stays off, when removed from another device", async () => {
    const { account, publicKey } = makeMac("Mac");
    await signIn(account, "gone@x.example");
    await account.setRemoteControl(true);
    const phone = await service.signIn("gone@x.example");
    await service.request(`/v1/computers/${publicKey}`, {
      method: "DELETE",
      token: phone.token,
    });
    await account.sync();
    await account.sync();
    expect(account.status()).toMatchObject({
      user: { email: "gone@x.example" },
      remoteControl: { enabled: false },
      notice: "removed_elsewhere",
    });
  });

  it("lists devices by name and signs one out, which ends remote control there", async () => {
    const studio = makeMac("Studio");
    const air = makeMac("Air");
    await signIn(studio.account, "two@x.example");
    await studio.account.setRemoteControl(true);
    await signIn(air.account, "two@x.example");

    const { devices } = await air.account.devices();
    expect(devices).toMatchObject([
      { name: "Air", platform: "macOS", current: true },
      { name: "Studio", platform: "macOS", current: false },
    ]);

    await air.account.signOutDevice(devices[1]?.id ?? "");
    expect((await air.account.devices()).devices).toHaveLength(1);
    await studio.account.sync();
    expect(studio.account.status()).toMatchObject({
      user: null,
      remoteControl: { enabled: false },
      notice: "signed_out_elsewhere",
    });
  });
});
