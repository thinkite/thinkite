import { generateKeyPairSync, sign } from "node:crypto";
import type { ComputerList } from "@thinkite/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { computerOwnMessage } from "./app.ts";
import { MAX_PAIRINGS_PER_IP, PAIRING_TTL_SECONDS } from "./pairing.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
  WEB,
} from "./testing/service.ts";

function makeComputer(name = "box") {
  const { privateKey, publicKey: key } = generateKeyPairSync("ed25519");
  const publicKey = (key.export({ format: "jwk" }) as { x: string }).x;
  const proof = (purpose: "pairing" | "leave") => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const message = computerOwnMessage(purpose, { publicKey, issuedAt });
    const signature = sign(null, Buffer.from(message), privateKey);
    return {
      publicKey,
      issuedAt,
      signature: signature.toString("base64url"),
    };
  };
  return {
    publicKey,
    proof,
    asks: () => ({ ...proof("pairing"), name, kind: "server" }),
  };
}

describe.skipIf(!TEST_DATABASE_URL)("adding a computer with a code", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());

  async function open(computer: ReturnType<typeof makeComputer>) {
    const res = await service.request("/v1/pairings", {
      body: computer.asks(),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { code: string; secret: string; url: string };
  }
  const collect = (code: string, secret: string) =>
    service.request(`/v1/pairings/${code}/collect`, { body: { secret } });
  const page = (token: string, code: string, rest = "") =>
    service.request(`/v1/pairings/${code}${rest}`, {
      token,
      ...(rest && { method: "POST" }),
    });
  const listed = async (token: string) => {
    const res = await service.request("/v1/computers", { token });
    return ((await res.json()) as ComputerList).computers;
  };

  it("lists the computer once it is allowed and hears of it", async () => {
    const { token, userId } = await service.signIn("pair@example.com");
    const computer = makeComputer("ubuntu");
    const { code, secret, url } = await open(computer);
    expect(code).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(url).toBe(`${WEB}/device?code=${code}`);
    expect(await (await collect(code, secret)).json()).toEqual({
      status: "waiting",
    });

    // As somebody would type it.
    const typed = code.replace("-", "").toLowerCase();
    expect(await (await page(token, typed)).json()).toEqual({
      name: "ubuntu",
      kind: "server",
    });
    expect((await page(token, typed, "/allow")).status).toBe(204);
    expect(await listed(token)).toEqual([]);

    // It learns the account, and nothing it could sign in with.
    expect(await (await collect(code, secret)).json()).toEqual({
      status: "allowed",
      user: { id: userId, email: "pair@example.com" },
    });
    expect(await listed(token)).toMatchObject([
      {
        publicKey: computer.publicKey,
        name: "ubuntu",
        kind: "server",
      },
    ]);
  });

  it("tells nobody else", async () => {
    const { token } = await service.signIn("quiet@example.com");
    const { code } = await open(makeComputer());
    expect((await page(token, code, "/allow")).status).toBe(204);
    expect((await collect(code, "guessed")).status).toBe(404);
    // Without a session the page's routes say nothing.
    expect((await service.request(`/v1/pairings/${code}`)).status).toBe(401);
  });

  it("hears it again if the answer got lost, but not once it was removed", async () => {
    const { token } = await service.signIn("once@example.com");
    const computer = makeComputer();
    const { code, secret } = await open(computer);
    await page(token, code, "/allow");
    expect((await collect(code, secret)).status).toBe(200);
    expect((await collect(code, secret)).status).toBe(200);
    await service.request(`/v1/devices/${computer.publicKey}`, {
      method: "DELETE",
      token,
    });
    expect((await collect(code, secret)).status).toBe(404);
    expect(await listed(token)).toEqual([]);
  });

  it("does not let one place take the turns of all others", async () => {
    const ask = async (ip: string, computer = makeComputer()) =>
      (await service.request("/v1/pairings", { ip, body: computer.asks() }))
        .status;
    const first = makeComputer();
    expect(await ask("203.0.113.1", first)).toBe(200);
    for (let i = 1; i < MAX_PAIRINGS_PER_IP; i++)
      expect(await ask("203.0.113.1")).toBe(200);
    expect(await ask("203.0.113.1")).toBe(429);
    expect(await ask("203.0.113.1", first)).toBe(200);
    expect(await ask("203.0.113.2")).toBe(200);
    // Whoever has one address of version 6 has very many.
    for (let i = 0; i < MAX_PAIRINGS_PER_IP; i++)
      expect(await ask(`2001:db8::${i + 1}`)).toBe(200);
    expect(await ask("2001:db8::ffff:1")).toBe(429);
  });

  it("is allowed by one account only", async () => {
    const first = await service.signIn("first@example.com");
    const second = await service.signIn("second@example.com");
    const { code, secret } = await open(makeComputer());
    expect((await page(first.token, code, "/allow")).status).toBe(204);
    expect((await page(second.token, code, "/allow")).status).toBe(404);
    const { user } = (await (await collect(code, secret)).json()) as {
      user: { id: string };
    };
    expect(user.id).toBe(first.userId);
  });

  it("ends when it is refused, asked for again, or too old", async () => {
    const { token } = await service.signIn("no@example.com");
    const refused = await open(makeComputer());
    expect((await page(token, refused.code, "/refuse")).status).toBe(204);
    expect((await collect(refused.code, refused.secret)).status).toBe(404);

    const computer = makeComputer();
    const old = await open(computer);
    const next = await open(computer);
    expect((await page(token, old.code)).status).toBe(404);
    expect((await page(token, next.code)).status).toBe(200);

    service.clock.now = Date.now() + (PAIRING_TTL_SECONDS + 1) * 1000;
    try {
      expect((await page(token, next.code, "/allow")).status).toBe(404);
      expect((await collect(next.code, next.secret)).status).toBe(404);
    } finally {
      service.clock.now = null;
    }
  });

  it("needs the key of the computer", async () => {
    const computer = makeComputer();
    const other = makeComputer();
    const body = { ...computer.asks(), publicKey: other.publicKey };
    const res = await service.request("/v1/pairings", { body });
    expect(res.status).toBe(400);
    // A proof for one thing is none for the other.
    const wrong = await service.request("/v1/computers/leave", {
      body: computer.proof("pairing"),
    });
    expect(wrong.status).toBe(400);
  });

  it("takes a computer off every list when it leaves", async () => {
    const { token } = await service.signIn("leave@example.com");
    const computer = makeComputer();
    const { code, secret } = await open(computer);
    await page(token, code, "/allow");
    await collect(code, secret);
    expect(await listed(token)).toHaveLength(1);
    const res = await service.request("/v1/computers/leave", {
      body: computer.proof("leave"),
    });
    expect(res.status).toBe(204);
    expect(await listed(token)).toEqual([]);
  });

  it("lets the web app ask, and no other site", async () => {
    const email = "web@example.com";
    const ask = (path: string, body: unknown, origin: string) =>
      service.request(path, { body, origin });
    const send = "/api/auth/email-otp/send-verification-otp";
    await ask(send, { email, type: "sign-in" }, WEB);
    const otp = service.sent.findLast((mail) => mail.email === email)?.otp;
    const signedIn = await ask(
      "/api/auth/sign-in/email-otp",
      { email, otp },
      WEB,
    );
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get("access-control-allow-origin")).toBe(WEB);
    // Else the page could not read its session.
    expect(signedIn.headers.get("access-control-expose-headers")).toContain(
      "set-auth-token",
    );
    expect(signedIn.headers.get("access-control-allow-credentials")).toBeNull();

    const other = await service.request("/v1/pairings/BCDF-GHJK", {
      origin: "http://other.example",
    });
    expect(other.headers.get("access-control-allow-origin")).not.toBe(
      "http://other.example",
    );
  });
});
