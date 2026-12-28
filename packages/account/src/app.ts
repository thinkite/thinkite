import { createPublicKey, verify } from "node:crypto";
import {
  type AccountApiError,
  type AccountApiErrorCode,
  COMPUTER_KINDS,
  COMPUTER_REGISTRATION_MAX_AGE_SECONDS,
  type Computer,
  type ComputerList,
  type DeviceList,
  computerRegistrationMessage,
  type IssuedCredential,
} from "@thinkite/protocol";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Pool } from "pg";
import * as v from "valibot";
import type { Auth } from "./auth.ts";
import {
  acceptAnswer,
  accountOf,
  answerAsking,
  ASK_TTL_SECONDS,
  ask,
  enterDevice,
  hearAnswer,
  ignoreAsking,
  leaveCircle,
  readCircle,
  requestMessage,
  writeCircle,
} from "./circle.ts";
import {
  forgetComputer,
  hasComputer,
  listComputers,
  listDevices,
  registerComputer,
  removeComputer,
  removeDevice,
} from "./db.ts";
import {
  allowPairing,
  endPairing,
  openPairing,
  PAIRING_TTL_SECONDS,
  pairingState,
  readCode,
  refusePairing,
  showCode,
  waitingComputer,
} from "./pairing.ts";
import type { CredentialSigner } from "./signing.ts";

/** An account lists at most this many computers. Far above real use; it
 *  only bounds what one account can store. */
export const MAX_COMPUTERS_PER_ACCOUNT = 20;

export interface AppDeps {
  auth: Auth;
  pool: Pool;
  signer: CredentialSigner;
  /** The web app, whose page `/device` asks from the browser. */
  webUrl: string;
  now?: () => number;
}

type Env = {
  Variables: { userId: string; sessionId: string; device: string };
};

/** Bounds what one account can store; a box with fifty keys has 10 KB. */
const text = (max: number) =>
  v.pipe(v.string(), v.minLength(1), v.maxLength(max));
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const keyText = v.pipe(v.string(), v.check(isPublicKey));

const registerBody = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
  kind: v.picklist(COMPUTER_KINDS),
  issuedAt: v.pipe(v.number(), v.safeInteger()),
  signature: v.pipe(v.string(), v.maxLength(128)),
});

const credentialBody = v.object({
  host: v.string(),
  client: v.string(),
});

const enterBody = v.object({ ...registerBody.entries, address: keyText });

const askBody = v.object({
  address: keyText,
  name: registerBody.entries.name,
  kind: registerBody.entries.kind,
  message: text(100),
  /** Whose account a computer that is in none wants to be in. */
  email: v.optional(
    v.pipe(v.string(), v.trim(), v.toLowerCase(), v.email(), v.maxLength(254)),
  ),
});

const boxBody = v.object({
  epoch: count,
  version: count,
  box: text(100_000),
  letters: v.optional(v.record(keyText, text(200)), {}),
  removed: v.optional(v.pipe(v.array(keyText), v.maxLength(100)), []),
});

const answerBody = v.object({
  publicKey: keyText,
  message: text(100),
  answer: text(500),
});

/** What a computer says for itself, without an account. */
const ownBody = v.object({
  publicKey: v.string(),
  issuedAt: v.pipe(v.number(), v.safeInteger()),
  signature: v.pipe(v.string(), v.maxLength(128)),
});

const pairingBody = v.object({
  ...ownBody.entries,
  name: registerBody.entries.name,
  kind: registerBody.entries.kind,
});

/** The exact bytes a computer signs to ask for a code, or to be taken off
 *  every list. Must match `remote/mod.rs` in packages/server. */
export const computerOwnMessage = (
  purpose: "pairing" | "leave",
  proof: { publicKey: string; issuedAt: number },
) =>
  [
    `thinkite-computer-${purpose}-v1`,
    proof.publicKey,
    String(proof.issuedAt),
  ].join("\n");

/** A base64url-encoded raw 32-byte key, in its one canonical spelling. */
function isPublicKey(value: string): boolean {
  const raw = Buffer.from(value, "base64url");
  return raw.length === 32 && raw.toString("base64url") === value;
}

function provesPossession(
  message: string,
  proof: { publicKey: string; issuedAt: number; signature: string },
  nowMs: number,
): boolean {
  const age = Math.abs(nowMs / 1000 - proof.issuedAt);
  if (age > COMPUTER_REGISTRATION_MAX_AGE_SECONDS) return false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: proof.publicKey },
      format: "jwk",
    });
    return verify(
      null,
      Buffer.from(message),
      key,
      Buffer.from(proof.signature, "base64url"),
    );
  } catch {
    return false;
  }
}

/**
 * The service as one fetch handler: Better Auth under `/api/auth`, and
 * Thinkite's own routes under `/v1` (documented with their types in
 * `@thinkite/protocol`).
 */
export function createApp(deps: AppDeps) {
  const { auth, pool, signer, webUrl } = deps;
  const now = deps.now ?? Date.now;
  const app = new Hono<Env>();

  // The page keeps its session in memory, so no cookies are let through.
  app.use(
    cors({
      origin: webUrl,
      allowHeaders: ["authorization", "content-type"],
      allowMethods: ["GET", "POST"],
      exposeHeaders: ["set-auth-token"],
      maxAge: 600,
    }),
  );

  const fail = (code: AccountApiErrorCode, status: 400 | 401 | 404 | 409) =>
    Response.json({ error: code } satisfies AccountApiError, { status });
  const noPairing = () =>
    Response.json({ error: "unknown_pairing" }, { status: 404 });
  const unknown = () =>
    Response.json({ error: "unknown_device" }, { status: 404 });

  app.get("/health", (c) => c.text("ok"));

  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  // ---- a computer that is in no account yet (pairing.ts)

  app.post("/v1/pairings", async (c) => {
    const body = v.safeParse(pairingBody, await c.req.json().catch(() => null));
    if (!body.success || !isPublicKey(body.output.publicKey)) {
      return fail("invalid_request", 400);
    }
    const proof = body.output;
    if (!provesPossession(computerOwnMessage("pairing", proof), proof, now())) {
      return fail("invalid_proof", 400);
    }
    const opened = await openPairing(pool, proof, new Date(now()));
    if (!opened) return Response.json({ error: "busy" }, { status: 429 });
    return c.json({
      code: showCode(opened.code),
      // Where to allow it.
      url: `${webUrl}/device?code=${showCode(opened.code)}`,
      secret: opened.secret,
      expiresIn: PAIRING_TTL_SECONDS,
    });
  });

  // The computer asks again and again. It is listed only once it hears of
  // it, so that one that gave up meanwhile is not on the list.
  app.post("/v1/pairings/:code/collect", async (c) => {
    const body = v.safeParse(
      // Computers that know nothing of the box leave the address out.
      v.object({ secret: v.string(), address: v.optional(keyText) }),
      await c.req.json().catch(() => null),
    );
    if (!body.success) return fail("invalid_request", 400);
    const code = readCode(c.req.param("code"));
    const state = await pairingState(
      pool,
      code,
      body.output.secret,
      new Date(now()),
    );
    if (!state) return noPairing();
    if (state.status === "waiting") return c.json({ status: "waiting" });
    const computer = await registerComputer(pool, {
      ...state.computer,
      userId: state.user.id,
      max: MAX_COMPUTERS_PER_ACCOUNT,
    });
    await endPairing(pool, code);
    if (!computer) return fail("too_many_computers", 409);
    const { address } = body.output;
    if (address) {
      await enterDevice(pool, {
        ...state.computer,
        address,
        userId: state.user.id,
        sessionId: null,
      });
    }
    return c.json({ status: "allowed", user: state.user });
  });

  app.post("/v1/computers/leave", async (c) => {
    const body = v.safeParse(ownBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const proof = body.output;
    if (!provesPossession(computerOwnMessage("leave", proof), proof, now())) {
      return fail("invalid_proof", 400);
    }
    await forgetComputer(pool, proof.publicKey);
    return c.body(null, 204);
  });

  // ---- what the devices of an account share (circle.ts). A device signs
  // each request with its key: a computer without a screen has no session.

  app.use("/v1/circle/*", async (c, next) => {
    const [scheme, given] = (c.req.header("authorization") ?? "").split(" ");
    const [publicKey = "", issued, signature = ""] = (given ?? "").split(".");
    const url = new URL(c.req.url);
    const proof = { publicKey, issuedAt: Number(issued), signature };
    const message = requestMessage({
      ...proof,
      method: c.req.method,
      path: url.pathname + url.search,
      body: await c.req.text(),
    });
    const isGenuine =
      scheme === "Thinkite" &&
      isPublicKey(publicKey) &&
      Number.isSafeInteger(proof.issuedAt) &&
      provesPossession(message, proof, now());
    if (!isGenuine) return fail("invalid_proof", 401);
    c.set("device", publicKey);
    await next();
  });

  app.post("/v1/circle/ask", async (c) => {
    const body = v.safeParse(askBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const { email = null, ...device } = body.output;
    const publicKey = c.get("device");
    const isAsked = await ask(
      pool,
      { ...device, publicKey },
      email,
      new Date(now()),
    );
    if (isAsked) return c.json({ expiresIn: ASK_TTL_SECONDS });
    return email === null
      ? fail("unauthenticated", 401)
      : Response.json({ error: "busy" }, { status: 429 });
  });

  app.get("/v1/circle/ask", async (c) => {
    const heard = await hearAnswer(pool, c.get("device"), new Date(now()));
    return heard ? c.json(heard) : unknown();
  });

  app.post("/v1/circle/accept", async (c) => {
    const body = v.safeParse(
      v.object({ userId: v.pipe(v.string(), v.uuid()) }),
      await c.req.json().catch(() => null),
    );
    if (!body.success) return fail("invalid_request", 400);
    const { userId } = body.output;
    const accepted = await acceptAnswer(pool, c.get("device"), userId);
    if (!accepted) return unknown();
    if (accepted.wasStranger) {
      const computer = await registerComputer(pool, {
        ...accepted.device,
        userId,
        max: MAX_COMPUTERS_PER_ACCOUNT,
      });
      if (!computer) {
        await leaveCircle(pool, c.get("device"));
        return fail("too_many_computers", 409);
      }
    }
    return c.json({ user: { id: userId, email: accepted.email } });
  });

  app.delete("/v1/circle/device", async (c) => {
    await leaveCircle(pool, c.get("device"));
    return c.body(null, 204);
  });

  app.use("/v1/circle/*", async (c, next) => {
    const userId = await accountOf(pool, c.get("device"));
    if (userId === null) return fail("unauthenticated", 401);
    c.set("userId", userId);
    await next();
  });

  app.get("/v1/circle/box", async (c) => {
    const known = Number(c.req.query("version") ?? 0);
    const circle = await readCircle(
      pool,
      c.get("userId"),
      c.get("device"),
      Number.isSafeInteger(known) ? known : 0,
      new Date(now()),
    );
    return c.json(circle);
  });

  app.put("/v1/circle/box", async (c) => {
    const body = v.safeParse(boxBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const isNext = await writeCircle(pool, {
      ...body.output,
      userId: c.get("userId"),
      from: c.get("device"),
    });
    return isNext
      ? c.body(null, 204)
      : Response.json({ error: "outdated" }, { status: 409 });
  });

  app.delete("/v1/circle/ask/:publicKey", async (c) => {
    await ignoreAsking(pool, c.get("userId"), c.req.param("publicKey"));
    return c.body(null, 204);
  });

  app.post("/v1/circle/answer", async (c) => {
    const body = v.safeParse(answerBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const { answer, ...asked } = body.output;
    const isHeard = await answerAsking(
      pool,
      { ...asked, text: answer, userId: c.get("userId") },
      new Date(now()),
    );
    return isHeard ? c.body(null, 204) : unknown();
  });

  // ---- everything below needs a session

  app.use("/v1/*", async (c, next) => {
    if (c.req.path.startsWith("/v1/circle/")) return next();
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return fail("unauthenticated", 401);
    c.set("userId", session.user.id);
    c.set("sessionId", session.session.id);
    await next();
  });

  app.get("/v1/computers", async (c) => {
    const computers = await listComputers(pool, c.get("userId"));
    return c.json({ computers } satisfies ComputerList);
  });

  // The computer lists itself when remote control is switched on. It
  // must prove it holds the key it lists: without that, a session could
  // fill its account with keys of computers it has never touched.
  app.put("/v1/computers/:publicKey", async (c) => {
    const publicKey = c.req.param("publicKey");
    const body = v.safeParse(
      registerBody,
      await c.req.json().catch(() => null),
    );
    if (!isPublicKey(publicKey) || !body.success) {
      return fail("invalid_request", 400);
    }
    const userId = c.get("userId");
    const proof = {
      userId,
      publicKey,
      issuedAt: body.output.issuedAt,
      signature: body.output.signature,
    };
    if (!provesPossession(computerRegistrationMessage(proof), proof, now()))
      return fail("invalid_proof", 400);

    const computer = await registerComputer(pool, {
      userId,
      publicKey,
      name: body.output.name,
      kind: body.output.kind,
      max: MAX_COMPUTERS_PER_ACCOUNT,
    });
    if (!computer) return fail("too_many_computers", 409);
    return c.json(computer satisfies Computer);
  });

  // A device that signed in may take part in what the devices share. From
  // here on it asks for itself.
  app.put("/v1/devices/:publicKey", async (c) => {
    const publicKey = c.req.param("publicKey");
    const body = v.safeParse(enterBody, await c.req.json().catch(() => null));
    if (!isPublicKey(publicKey) || !body.success) {
      return fail("invalid_request", 400);
    }
    const { name, kind, address, ...rest } = body.output;
    const userId = c.get("userId");
    const proof = { userId, publicKey, ...rest };
    if (!provesPossession(computerRegistrationMessage(proof), proof, now()))
      return fail("invalid_proof", 400);
    const sessionId = c.get("sessionId");
    await enterDevice(pool, {
      publicKey,
      address,
      name,
      kind,
      userId,
      sessionId,
    });
    return c.body(null, 204);
  });

  // From the computer when the switch goes off, or from any signed-in
  // device that wants it gone. Removing what is not there is not an error.
  app.delete("/v1/computers/:publicKey", async (c) => {
    await removeComputer(pool, c.get("userId"), c.req.param("publicKey"));
    return c.body(null, 204);
  });

  // For the page: which computer waits with a code, and what to do with it.
  app.get("/v1/pairings/:code", async (c) => {
    const code = readCode(c.req.param("code"));
    const computer = await waitingComputer(pool, code, new Date(now()));
    return computer ? c.json(computer) : noPairing();
  });

  app.post("/v1/pairings/:code/allow", async (c) => {
    const code = readCode(c.req.param("code"));
    const isAllowed = await allowPairing(
      pool,
      code,
      c.get("userId"),
      new Date(now()),
    );
    return isAllowed ? c.body(null, 204) : noPairing();
  });

  app.post("/v1/pairings/:code/refuse", async (c) => {
    await refusePairing(pool, readCode(c.req.param("code")));
    return c.body(null, 204);
  });

  app.get("/v1/devices", async (c) => {
    const devices = await listDevices(
      pool,
      c.get("userId"),
      c.get("sessionId"),
    );
    return c.json({ devices } satisfies DeviceList);
  });

  // Signs that device out. It gets no new credentials from here on; a
  // connection it already has ends when its last credential expires.
  app.delete("/v1/devices/:id", async (c) => {
    await removeDevice(pool, c.get("userId"), c.req.param("id"));
    return c.body(null, 204);
  });

  // A device asks to be let into one of the account's computers. The
  // check that matters here is the list: a computer removed from it gets
  // no new credentials, so it is unreachable once the last one expires.
  app.post("/v1/credentials", async (c) => {
    const body = v.safeParse(
      credentialBody,
      await c.req.json().catch(() => null),
    );
    if (
      !body.success ||
      !isPublicKey(body.output.host) ||
      !isPublicKey(body.output.client)
    ) {
      return fail("invalid_request", 400);
    }
    const userId = c.get("userId");
    if (!(await hasComputer(pool, userId, body.output.host))) {
      return fail("unknown_computer", 404);
    }
    const issued = signer.mint(
      { sub: userId, client: body.output.client, host: body.output.host },
      now(),
    );
    return c.json(issued satisfies IssuedCredential);
  });

  return app;
}
