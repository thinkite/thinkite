import { type ChildProcess } from "node:child_process";
import type { IssuedCredential } from "@thinkite/protocol";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  makeDevice,
  SERVER,
  startComputer,
  type TestComputer,
} from "./testing/computer.ts";
import { browseProvider, stubProvider } from "./testing/provider.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

/**
 * The one sign-in of a computer, which the app and `thinkite` on the command
 * line share. The app asks the server just like `ask` does here.
 */

interface View {
  accountID: string | null;
  email: string | null;
  listening: boolean;
  isLeaving: boolean;
  wasTurnedOut: boolean;
}
interface Device {
  id: string;
  name: string | null;
  current: boolean;
}

const REMOTE = "/experimental/remote";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

describe.skipIf(!TEST_DATABASE_URL || !SERVER)("the sign-in", () => {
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

  async function makeMac(name = "Mac") {
    const mac = await startComputer(service.signer.publicKey, web.url, name);
    cleanups.push(mac.stop);
    return mac;
  }

  const view = async (mac: TestComputer) =>
    (await mac.ask<View>("GET", REMOTE)).body;
  const devices = async (mac: TestComputer) =>
    (await mac.ask<Device[]>("GET", `${REMOTE}/device`)).body;

  const askCode = (mac: TestComputer, email: string) =>
    mac.ask<{ kind: string }>("POST", `${REMOTE}/mail`, { email });
  async function signIn(mac: TestComputer, email: string) {
    expect((await askCode(mac, email)).status).toBe(204);
    const code = service.sent.findLast((mail) => mail.email === email)?.otp;
    const res = await mac.ask<View>("PUT", REMOTE, { email, code });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  async function listed(email: string) {
    const { token } = await service.signIn(email);
    const res = await service.request("/v1/computers", { token });
    const { computers } = (await res.json()) as {
      computers: Array<{ name: string; publicKey: string }>;
    };
    return computers;
  }

  /** What the command said by the end. */
  async function run(mac: TestComputer, command: string, ...rest: string[]) {
    const child: ChildProcess = mac.run(command, web.url, ...rest);
    let said = "";
    child.stdout!.on("data", (part) => (said += part));
    child.stderr!.on("data", (part) => (said += part));
    await new Promise((done) => child.once("exit", done));
    return said;
  }

  it("needs no session, and lets the devices of the account reach the computer", async () => {
    const mac = await makeMac("悦’s MacBook (Pro)");
    expect(await signIn(mac, "mac@x.example")).toMatchObject({
      email: "mac@x.example",
      listening: true,
    });
    const { rows } = await service.pool.query(
      `select 1 from session s join "user" u on u.id = s."userId" where u.email = 'mac@x.example'`,
    );
    expect(rows).toEqual([]);
    expect(await listed("mac@x.example")).toMatchObject([
      { publicKey: mac.publicKey, name: "悦’s MacBook (Pro)" },
    ]);
    // The command line has the same sign-in.
    expect(await run(mac, "status")).toMatch(/mac@x\.example[^]*on/);
    expect(await run(mac, "login")).toContain("already");
    await run(mac, "logout");
    expect(await view(mac)).toMatchObject({
      accountID: null,
      email: null,
      listening: false,
    });
    expect(await run(mac, "status")).toMatch(/none[^]*off/);
  });

  it("says what is wrong with an address or a code", async () => {
    const mac = await makeMac();
    expect((await askCode(mac, "nonsense")).body.kind).toBe("invalid_email");
    await askCode(mac, "codes@x.example");
    const code = service.sent.at(-1)!.otp;
    const enter = async (typed: string) =>
      (
        await mac.ask<{ kind: string }>("PUT", REMOTE, {
          email: "codes@x.example",
          code: typed,
        })
      ).body.kind;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) expect(await enter(wrong)).toBe("invalid_code");
    expect(await enter(code)).toBe("too_many_attempts");
    expect((await view(mac)).accountID).toBeNull();
  });

  it("signs in with Apple, in a browser that comes back", async () => {
    const mac = await makeMac("Appled");
    stubProvider("apple", { email: "apple@x.example" });
    cleanups.push(() => vi.unstubAllGlobals());
    const begin = async () =>
      (
        await mac.ask<{ attemptID: string; url: string }>(
          "POST",
          `${REMOTE}/browser`,
          { provider: "apple" },
        )
      ).body;
    const status = async (id: string) =>
      (await mac.ask<object>("GET", `${REMOTE}/browser/${id}`)).body;

    const refused = await begin();
    let { end } = await browseProvider(service, refused.url, {
      error: "access_denied",
    });
    expect((await fetch(end)).status).toBe(400);
    expect(await status(refused.attemptID)).toMatchObject({
      status: "failed",
      message: "access_denied",
    });
    expect((await view(mac)).accountID).toBeNull();

    const attempt = await begin();
    expect(await status(attempt.attemptID)).toMatchObject({
      status: "pending",
    });
    ({ end } = await browseProvider(service, attempt.url, { code: "x" }));
    expect((await fetch(end)).status).toBe(200);
    expect(await status(attempt.attemptID)).toMatchObject({
      status: "complete",
    });
    expect(await view(mac)).toMatchObject({
      email: "apple@x.example",
      listening: true,
    });
    expect(await listed("apple@x.example")).toMatchObject([
      { publicKey: mac.publicKey, name: "Appled" },
    ]);
  });

  it("lists where the account is signed in, and ends one of them", async () => {
    const old = await makeMac("Old");
    const fresh = await makeMac("Fresh’s (2)");
    await signIn(old, "two@x.example");
    await signIn(fresh, "two@x.example");
    const phone = await service.signIn("two@x.example");
    const all = await devices(old);
    expect(all).toMatchObject([
      { name: "Old", current: true },
      { name: null, current: false },
      { name: "Fresh’s (2)", current: false },
    ]);
    await old.ask("DELETE", `${REMOTE}/device/${all[1]!.id}`);
    expect(
      (await service.request("/v1/devices", { token: phone.token })).status,
    ).toBe(401);
    await old.ask("DELETE", `${REMOTE}/device/${fresh.publicKey}`);
    expect(await devices(old)).toHaveLength(1);

    expect((await fresh.ask("GET", `${REMOTE}/device`)).status).toBe(400);
    expect(await view(fresh)).toMatchObject({
      accountID: null,
      listening: false,
      wasTurnedOut: true,
    });
  });

  it("is allowed on the page, without a session on the computer", async () => {
    const box = await makeMac("Box");
    const child = box.run("login", web.url);
    let said = "";
    child.stdout!.on("data", (part) => (said += part));
    child.stderr!.on("data", (part) => (said += part));
    const ended = new Promise((done) => child.once("exit", done));
    const page = await vi.waitFor(() => {
      const code = /device\?code=([A-Z-]+)/.exec(said)?.[1];
      if (!code) throw new Error(`no code yet: ${said}`);
      return code;
    }, 10_000);
    const { token, userId } = await service.signIn("box@x.example");
    await service.request(`/v1/pairings/${page}/allow`, {
      method: "POST",
      token,
    });
    expect(await ended, said).toBe(0);
    expect(said).toContain("Box is now in the account of box@x.example");

    // The phone reaches it now, and no other device can use its credential.
    const [phone, thief] = [await makeDevice(), await makeDevice()];
    cleanups.push(phone.close, thief.close);
    const res = await service.request("/v1/credentials", {
      token,
      body: { host: box.publicKey, client: phone.publicKey },
    });
    const { credential } = (await res.json()) as IssuedCredential;
    const address = box.address();
    expect((await phone.hello(address, credential)).type).toBe("server_info");
    expect(await thief.hello(address, credential)).toMatchObject({
      reason: "wrong_client",
    });
    expect((await view(box)).accountID).toBe(userId);
    expect(await run(box, "devices")).toContain("Box (this computer)");
  }, 30_000);

  it("ends here at once without a network, and there later", async () => {
    const mac = await makeMac();
    await signIn(mac, "offline@x.example");
    const down = vi
      .spyOn(service.app, "request")
      .mockImplementation(async () => new Response(null, { status: 503 }));
    cleanups.push(() => down.mockRestore());
    await mac.ask("DELETE", REMOTE);
    expect(await view(mac)).toMatchObject({
      accountID: null,
      listening: false,
      isLeaving: true,
    });
    down.mockRestore();
    expect(await listed("offline@x.example")).toHaveLength(1);
    await mac.ask("DELETE", REMOTE);
    expect(await view(mac)).toMatchObject({ isLeaving: false });
    expect(await listed("offline@x.example")).toEqual([]);
  });

  it("moves to another account", async () => {
    const mac = await makeMac();
    await signIn(mac, "one@x.example");
    await signIn(mac, "other@x.example");
    expect(await listed("one@x.example")).toEqual([]);
    expect(await listed("other@x.example")).toHaveLength(1);
  });
});
