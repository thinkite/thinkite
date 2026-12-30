import { createHash, randomBytes } from "node:crypto";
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
  browseProvider,
  type Provider,
  stubProvider,
} from "./testing/provider.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
  WEB,
} from "./testing/service.ts";

const APP = "http://127.0.0.1:4711/callback";

/** What an app makes up for one sign-in. */
function makeStart(back = APP, provider: Provider = "google") {
  const secret = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(secret).digest("base64url");
  const query = new URLSearchParams({ back, challenge, state: "my-state" });
  return { secret, path: `/v1/sign-in/${provider}?${query}` };
}

describe.skipIf(!TEST_DATABASE_URL)("sign-in with Google or Apple", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());
  afterEach(() => vi.unstubAllGlobals());

  const browse = (path: string, answer: Record<string, string>) =>
    browseProvider(service, path, answer);

  const redeem = (code: string | null, secret: string) =>
    service.request("/api/auth/sign-in/browser", {
      body: { code, secret },
      userAgent: "Thinkite/1 (iOS; iPhone)",
    });

  async function signIn(email: string, provider: Provider = "google") {
    const revoked = stubProvider(provider, { email });
    const { secret, path } = makeStart(APP, provider);
    const { end, cookies } = await browse(path, { code: "from-there" });
    const res = await redeem(end.searchParams.get("code"), secret);
    const { user } = (await res.json()) as { user: { id: string } };
    return {
      user,
      token: res.headers.get("set-auth-token"),
      end,
      cookies,
      revoked,
    };
  }

  it("makes an account, and gives the session to the app alone", async () => {
    const { user, token, end, cookies } = await signIn("new@g.example");
    expect(end.origin + end.pathname).toBe(APP);
    expect(end.searchParams.get("state")).toBe("my-state");
    expect([...cookies.keys()].join()).not.toContain("session_token");
    const { rows } = await service.pool.query(
      `select token, "userAgent" from session where "userId" = $1`,
      [user.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].userAgent).toContain("iPhone");
    expect(
      (await service.request("/v1/computers", { token: token! })).status,
    ).toBe(200);
  });

  it("leads to the account of the same address, and tells it once", async () => {
    const phone = await service.signIn("both@g.example");
    await service.request("/v1/push", {
      method: "PUT",
      token: phone.token,
      body: { app: "dev.thinkite.ios", token: "ab".repeat(32) },
    });
    const before = service.pushed.length;
    expect((await signIn("Both@g.example")).user.id).toBe(phone.userId);
    await vi.waitFor(() => expect(service.pushed).toHaveLength(before + 1));
    expect(service.pushed.at(-1)!.push.text).toContain("iPhone");
    // And back again with a code.
    expect((await service.signIn("both@g.example")).userId).toBe(phone.userId);
  });

  it("keeps nothing of Google's but who it is", async () => {
    const { user } = await signIn("little@g.example");
    const { rows } = await service.pool.query(
      `select a."accessToken", a."refreshToken", a."idToken", u.name, u.image
       from account a join "user" u on u.id = a."userId" where u.id = $1`,
      [user.id],
    );
    expect(rows).toEqual([
      {
        accessToken: null,
        refreshToken: null,
        idToken: null,
        name: "",
        image: null,
      },
    ]);
  });

  it("signs in with Apple too, and tells Apple when the account is gone", async () => {
    const email = "apple@g.example";
    const google = await signIn(email);
    const { user, token, revoked } = await signIn(email, "apple");
    expect(user.id).toBe(google.user.id);
    await service.request("/v1/account/delete-code", {
      token: token!,
      body: {},
    });
    const { otp } = service.sent.findLast((mail) => mail.email === email)!;
    const gone = await service.request("/v1/account", {
      method: "DELETE",
      token: token!,
      body: { code: otp },
    });
    expect(gone.status).toBe(204);
    expect(revoked).toEqual(["refresh"]);
  });

  it("does not take an address that Google has not checked", async () => {
    await service.signIn("victim@g.example");
    stubProvider("google", { email: "victim@g.example", isVerified: false });
    const { end } = await browse(makeStart().path, { code: "from-there" });
    expect(end.searchParams.get("error")).toBeTruthy();
    expect(end.searchParams.has("code")).toBe(false);
  });

  it("takes a code once, and only with the secret", async () => {
    stubProvider("google", { email: "once@g.example" });
    const open = async () => {
      const { secret, path } = makeStart();
      const { end } = await browse(path, { code: "from-there" });
      return { secret, code: end.searchParams.get("code") };
    };
    const seen = await open();
    expect((await redeem(seen.code, "guess")).status).toBe(400);
    expect((await redeem(seen.code, seen.secret)).status).toBe(400);
    const mine = await open();
    expect((await redeem(mine.code, mine.secret)).status).toBe(200);
    expect((await redeem(mine.code, mine.secret)).status).toBe(400);
  });

  it("goes back when the user says no", async () => {
    const { end } = await browse(makeStart(`${WEB}/device`).path, {
      error: "access_denied",
    });
    expect(end.href).toContain(`${WEB}/device?`);
    expect(Object.fromEntries(end.searchParams)).toEqual({
      state: "my-state",
      error: "access_denied",
    });
  });

  it("goes back to Thinkite only", async () => {
    for (const back of [
      "https://evil.example/device",
      "http://127.0.0.1:4711/callback@evil.example",
      "http://127.0.0.1.evil.example:80/callback",
      "javascript://sign-in",
      `${WEB}/device?x`,
    ]) {
      const res = await service.request(makeStart(back).path);
      expect(res.status, back).toBe(400);
    }
    for (const back of ["thinkite://sign-in", "thinkite-dev://sign-in"])
      expect((await service.request(makeStart(back).path)).status).toBe(302);
  });
});
