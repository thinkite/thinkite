import { type ChildProcess } from "node:child_process";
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
 * The one sign-in of a computer, which the app and `thinkite` on the command
 * line share. The app asks the server just like `ask` does here.
 */

interface View {
  state: string;
  email: string | null;
  code: string | null;
  isLeaving: boolean;
  wasTurnedOut: boolean;
}
interface Device {
  id: string;
  name: string;
  current: boolean;
  isIn: boolean | null;
  isAsking: boolean;
  createdAt: string | null;
}

const CIRCLE = "/experimental/circle";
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
    (await mac.ask<View>("GET", CIRCLE)).body;
  const devices = async (mac: TestComputer) =>
    (await mac.ask<Device[]>("GET", `${CIRCLE}/device`)).body;

  const askCode = (mac: TestComputer, email: string) =>
    mac.ask<{ kind: string }>("POST", `${CIRCLE}/mail`, { email });
  async function signIn(mac: TestComputer, email: string) {
    expect((await askCode(mac, email)).status).toBe(204);
    const code = service.sent.findLast((mail) => mail.email === email)?.otp;
    const res = await mac.ask<View>("PUT", CIRCLE, { email, code });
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

  it("needs no session, and the remote control switch is the account's list", async () => {
    const mac = await makeMac("悦’s MacBook (Pro)");
    expect(await signIn(mac, "mac@x.example")).toMatchObject({
      state: "in",
      email: "mac@x.example",
      code: null,
    });
    const { rows } = await service.pool.query(
      `select 1 from session s join "user" u on u.id = s."userId" where u.email = 'mac@x.example'`,
    );
    expect(rows).toEqual([]);
    expect(await mac.remote()).toMatchObject({ ownerID: null });
    expect((await mac.remote("PUT")).listening).toBe(true);
    expect(await listed("mac@x.example")).toMatchObject([
      { publicKey: mac.publicKey, name: "悦’s MacBook (Pro)" },
    ]);
    expect((await mac.remote("DELETE")).listening).toBe(false);
    expect(await listed("mac@x.example")).toEqual([]);
  });

  it("is the same for the app and the command line", async () => {
    const mac = await makeMac();
    await signIn(mac, "both@x.example");
    expect(await run(mac, "status")).toMatch(/both@x\.example[^]*off/);
    // The app leaves remote control off, and logging in turns it on.
    expect(await run(mac, "login")).toContain("can reach it again");
    expect((await mac.remote()).listening).toBe(true);
    expect(await run(mac, "login")).toContain("already");
    await run(mac, "logout");
    expect(await view(mac)).toMatchObject({ state: "signedOut", email: null });
    expect(await mac.remote()).toMatchObject({ ownerID: null });
    expect(await listed("both@x.example")).toEqual([]);

    // Logged in on the command line, the app shows the same.
    const login = mac.run("login", web.url);
    let said = "";
    login.stdout!.on("data", (part) => (said += part));
    const page = await vi.waitFor(() => {
      const code = /device\?code=([A-Z-]+)#/.exec(said)?.[1];
      if (!code) throw new Error(`no code yet: ${said}`);
      return code;
    }, 10_000);
    const { token } = await service.signIn("both@x.example");
    const ended = new Promise((done) => login.once("exit", done));
    await service.request(`/v1/pairings/${page}/allow`, {
      method: "POST",
      token,
    });
    await ended;
    expect(await view(mac)).toMatchObject({
      state: "in",
      email: "both@x.example",
    });
    await mac.ask("DELETE", CIRCLE);
    expect(await run(mac, "status")).toContain("none");
  }, 30_000);

  it("has remote control on again after signing out and in, unless it was off", async () => {
    const mac = await makeMac();
    await signIn(mac, "back@x.example");
    await mac.remote("PUT");
    await mac.ask("DELETE", CIRCLE);
    expect(await mac.remote()).toMatchObject({
      ownerID: null,
      listening: false,
    });
    expect(await listed("back@x.example")).toEqual([]);
    // Not for somebody else.
    await signIn(mac, "guest@x.example");
    expect((await mac.remote()).ownerID).toBeNull();
    await mac.ask("DELETE", CIRCLE);
    await signIn(mac, "back@x.example");
    expect((await mac.remote()).listening).toBe(true);
    expect(await listed("back@x.example")).toHaveLength(1);

    await mac.remote("DELETE");
    await mac.ask("DELETE", CIRCLE);
    await signIn(mac, "back@x.example");
    expect((await mac.remote()).ownerID).toBeNull();
  });

  it("has remote control on again only once another device let it in", async () => {
    const old = await makeMac("Old");
    const mac = await makeMac("Mac");
    const letIn = async (code: string | null) => {
      const res = await old.ask("POST", `${CIRCLE}/approve`, { code });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    await signIn(old, "wait@x.example");
    await letIn((await signIn(mac, "wait@x.example")).code);
    await mac.remote("PUT");
    await mac.ask("DELETE", CIRCLE);
    // The key that the Mac has kept is worth nothing from here on.
    await old.ask("DELETE", `${CIRCLE}/device/${mac.publicKey}`);
    const { state, code } = await signIn(mac, "wait@x.example");
    expect(state).toBe("waiting");
    expect((await mac.remote()).ownerID).toBeNull();
    await letIn(code);
    await vi.waitFor(async () =>
      expect((await mac.remote()).listening).toBe(true),
    );
  }, 40_000);

  it("never looks as if the code were void while it is let in", async () => {
    const old = await makeMac("Old");
    const mac = await makeMac("Mac");
    await signIn(old, "blink@x.example");
    const { code } = await signIn(mac, "blink@x.example");
    const approved = old.ask("POST", `${CIRCLE}/approve`, { code });
    let last = await view(mac);
    while (last.state === "waiting") {
      expect(last.code).toBe(code);
      last = await view(mac);
    }
    expect(last).toMatchObject({ state: "in", code: null });
    expect((await approved).status).toBe(200);
  }, 30_000);

  it("has no remote control before another device let it in", async () => {
    const old = await makeMac("Old");
    const mac = await makeMac("Mac");
    await signIn(old, "early@x.example");
    const { code } = await signIn(mac, "early@x.example");
    expect(await mac.remote("PUT")).toMatchObject({
      ownerID: null,
      listening: false,
    });
    expect(await listed("early@x.example")).toEqual([]);
    await old.ask("POST", `${CIRCLE}/approve`, { code });
    // Then it goes on by itself.
    await vi.waitFor(async () =>
      expect((await mac.remote()).listening).toBe(true),
    );
    expect(await listed("early@x.example")).toMatchObject([{ name: "Mac" }]);
  }, 30_000);

  it("says what is wrong with an address or a code", async () => {
    const mac = await makeMac();
    expect((await askCode(mac, "nonsense")).body.kind).toBe("invalid_email");
    await askCode(mac, "codes@x.example");
    const code = service.sent.at(-1)!.otp;
    const enter = async (typed: string) =>
      (
        await mac.ask<{ kind: string }>("PUT", CIRCLE, {
          email: "codes@x.example",
          code: typed,
        })
      ).body.kind;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) expect(await enter(wrong)).toBe("invalid_code");
    expect(await enter(code)).toBe("too_many_attempts");
    expect((await view(mac)).state).toBe("signedOut");
  });

  it("lets another device turn remote control off for good", async () => {
    const mac = await makeMac();
    await signIn(mac, "gone@x.example");
    await mac.remote("PUT");
    const { token } = await service.signIn("gone@x.example");
    await service.request(`/v1/computers/${mac.publicKey}`, {
      method: "DELETE",
      token,
    });
    for (let i = 0; i < 2; i++) {
      await mac.ask("POST", `${CIRCLE}/sync`);
      expect(await mac.remote()).toMatchObject({
        ownerID: null,
        wasRemoved: true,
      });
    }
    expect((await view(mac)).state).toBe("in");
    expect(await mac.remote("PUT")).toMatchObject({ wasRemoved: false });
  });

  it("lists where the account is signed in, and ends one of them", async () => {
    const old = await makeMac("Old");
    const fresh = await makeMac("Fresh");
    await signIn(old, "two@x.example");
    const { code } = await signIn(fresh, "two@x.example");
    const phone = await service.signIn("two@x.example");
    await old.ask("POST", `${CIRCLE}/sync`);
    expect(await devices(old)).toMatchObject([
      { name: "Fresh", isAsking: true, isIn: false },
      { name: "Old", isAsking: false, isIn: true, current: true },
      { isIn: false },
    ]);
    const approved = await old.ask("POST", `${CIRCLE}/approve`, { code });
    expect(approved.status).toBe(200);
    await fresh.remote("PUT");

    const [, , other] = await devices(old);
    const session = (await devices(old)).find((one) => one.isIn === false)!;
    expect(other).toBeDefined();
    await old.ask("DELETE", `${CIRCLE}/device/${session.id}`);
    expect(
      (await service.request("/v1/devices", { token: phone.token })).status,
    ).toBe(401);
    await old.ask("DELETE", `${CIRCLE}/device/${fresh.publicKey}`);
    expect(await devices(old)).toHaveLength(1);

    await fresh.ask("POST", `${CIRCLE}/sync`);
    expect(await view(fresh)).toMatchObject({
      state: "signedOut",
      wasTurnedOut: true,
    });
    await vi.waitFor(async () =>
      expect(await fresh.remote()).toMatchObject({ ownerID: null }),
    );
  }, 30_000);

  it("hears at once that another device refused it", async () => {
    const old = await makeMac("Old");
    const fresh = await makeMac("Fresh");
    await signIn(old, "refused@x.example");
    expect((await signIn(fresh, "refused@x.example")).state).toBe("waiting");
    await old.ask("DELETE", `${CIRCLE}/device/${fresh.publicKey}`);
    const seen: View[] = [];
    await vi.waitFor(async () => {
      seen.push(await view(fresh));
      expect(seen.at(-1)).toMatchObject({
        state: "signedOut",
        wasTurnedOut: true,
      });
    }, 6_000);
    // Never as if the code had only run out.
    expect(seen.some((one) => one.state === "waiting" && !one.code)).toBe(
      false,
    );
  });

  it("can be taken back on the page that allowed it", async () => {
    const old = await makeMac("Old");
    const box = await makeMac("Box");
    await signIn(old, "oops@x.example");
    const child = box.run("login", web.url);
    let said = "";
    child.stdout!.on("data", (part) => (said += part));
    child.stderr!.on("data", (part) => (said += part));
    const ended = new Promise((done) => child.once("exit", done));
    const page = await vi.waitFor(() => {
      const code = /device\?code=([A-Z-]+)#/.exec(said)?.[1];
      if (!code) throw new Error(`no code yet: ${said}`);
      return code;
    }, 10_000);
    const { token } = await service.signIn("oops@x.example");
    const shown = await service.request(`/v1/pairings/${page}`, { token });
    expect(await shown.json()).toMatchObject({ name: "Box", needsCode: true });
    await service.request(`/v1/pairings/${page}/allow`, {
      method: "POST",
      token,
    });
    await vi.waitFor(() => expect(said).toContain("One more step"), 10_000);
    await old.ask("POST", `${CIRCLE}/sync`);
    expect(await devices(old)).toMatchObject([{ name: "Box" }, {}, {}]);

    // The page has signed out by now.
    const back = await service.request(`/v1/pairings/${page}/refuse`, {
      method: "POST",
    });
    expect(back.status).toBe(204);
    expect(await ended).not.toBe(0);
    expect(said).toContain("taken out of the account");
    expect((await view(box)).state).toBe("signedOut");
    await old.ask("POST", `${CIRCLE}/sync`);
    expect((await devices(old)).map((one) => one.name)).not.toContain("Box");
    expect(await listed("oops@x.example")).toEqual([]);
  }, 30_000);

  it("waits with one code, however often somebody asks for one", async () => {
    const old = await makeMac("Old");
    const fresh = await makeMac("Fresh");
    await signIn(old, "race@x.example");
    // A window asks for a code as soon as it sees that there is none.
    let isDone = false;
    const window = (async () => {
      while (!isDone) {
        const { state, code } = await view(fresh);
        if (state !== "waiting" || code) continue;
        await fresh.ask("POST", `${CIRCLE}/code`);
        return "asked";
      }
      return "had one";
    })();
    await signIn(fresh, "race@x.example");
    isDone = true;
    expect(await window).toBe("had one");
    await Promise.all([1, 2, 3].map(() => fresh.ask("POST", `${CIRCLE}/code`)));
    const { code } = await view(fresh);
    const approved = await old.ask("POST", `${CIRCLE}/approve`, { code });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await view(fresh)).state).toBe("in");
  }, 40_000);

  it("ends here at once without a network, and there later", async () => {
    const mac = await makeMac();
    await signIn(mac, "offline@x.example");
    await mac.remote("PUT");
    const down = vi
      .spyOn(service.app, "request")
      .mockImplementation(async () => new Response(null, { status: 503 }));
    cleanups.push(() => down.mockRestore());
    await mac.ask("DELETE", CIRCLE);
    expect(await view(mac)).toMatchObject({
      state: "signedOut",
      isLeaving: true,
    });
    expect((await mac.remote()).listening).toBe(false);
    down.mockRestore();
    expect(await listed("offline@x.example")).toHaveLength(1);
    await mac.ask("POST", `${CIRCLE}/sync`);
    expect(await view(mac)).toMatchObject({ isLeaving: false });
    expect(await listed("offline@x.example")).toEqual([]);
  });

  it("moves to another account without the keys of the first", async () => {
    const mac = await makeMac();
    await signIn(mac, "one@x.example");
    await mac.remote("PUT");
    await mac.ask("POST", "/integration/openai/connect/key", {
      key: "sk-secret-one",
      label: "one",
    });
    await signIn(mac, "other@x.example");
    expect(mac.read("circle.json")).not.toContain("sk-secret-one");
    expect(await listed("one@x.example")).toEqual([]);
    await vi.waitFor(async () =>
      expect(await mac.remote()).toMatchObject({ ownerID: null }),
    );
  });
});
