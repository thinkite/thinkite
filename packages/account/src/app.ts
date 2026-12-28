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
import { getIP } from "better-auth/api";
import { type Context, Hono, type HonoRequest } from "hono";
import { cors } from "hono/cors";
import type { Pool } from "pg";
import * as v from "valibot";
import type { Auth, ReviewAccount } from "./auth.ts";
import {
  accountOf,
  answerAsking,
  ASK_TTL_SECONDS,
  ask,
  enterDevice,
  hasKey,
  hearAnswer,
  removeFromCircle,
  leaveCircle,
  PASS_HEADER,
  readCircle,
  requestMessage,
  writeCircle,
} from "./circle.ts";
import {
  deleteAccount,
  forgetComputer,
  hasComputer,
  listComputers,
  listDevices,
  registerComputer,
  removeComputer,
  removeDevice,
} from "./db.ts";
import type { OtpMailer } from "./email.ts";
import { checkCode, MAILED_CODE_TTL_SECONDS, mailCode } from "./mailed-code.ts";
import {
  allowPairing,
  openPairing,
  PAIRING_TTL_SECONDS,
  pairingState,
  readCode,
  refusePairing,
  showCode,
  waitingComputer,
} from "./pairing.ts";
import { PUSH_APPS, type Pusher, setPushAddress, tellOthers } from "./push.ts";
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
  mailer: OtpMailer;
  pusher: Pusher | null;
  /** Lets work finish after the answer was sent. */
  background: (work: Promise<unknown>) => void;
  reviewAccount?: ReviewAccount | null;
  now?: () => number;
}

type Env = {
  Variables: { userId: string; sessionId: string | null; device: string };
};

/** `authorization: Thinkite …`, see `requestMessage`. */
const DEVICE_SCHEME = "Thinkite";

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

/** Phones share the keys as well, but nobody can reach them. */
const deviceKind = v.picklist([...COMPUTER_KINDS, "phone"]);

const enterBody = v.object({
  ...registerBody.entries,
  kind: deviceKind,
  address: keyText,
  /** To the session that brings it in. */
  isTied: v.optional(v.boolean(), true),
});

const askBody = v.object({
  address: keyText,
  name: registerBody.entries.name,
  kind: deviceKind,
  message: text(100),
});

const pushBody = v.object({
  app: v.picklist(PUSH_APPS),
  token: v.pipe(v.string(), v.regex(/^[0-9a-f]{64,200}$/i)),
});

const boxBody = v.object({
  epoch: count,
  version: count,
  box: text(100_000),
  /** What the pass is checked against from now on. */
  passHash: keyText,
  /** From the email, to start over. */
  code: v.optional(text(10)),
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
  epochs: v.optional(
    v.pipe(
      v.record(v.pipe(v.string(), v.uuid()), count),
      v.check((epochs) => Object.keys(epochs).length <= 100),
    ),
    {},
  ),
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
  const refuse = (error: string, status: 400 | 403 | 409 | 429) =>
    Response.json({ error }, { status });
  const unknown = () =>
    Response.json({ error: "unknown_device" }, { status: 404 });

  /** A device speaks for itself only, unlike somebody with a session. */
  const isOwn = (c: Context<Env>, publicKey: string) =>
    c.get("sessionId") !== null || publicKey === c.get("device");

  const mailed = async (
    userId: string,
    purpose: "start-over" | "delete-account",
  ) =>
    (await mailCode(pool, userId, purpose, deps, new Date(now())))
      ? Response.json({ expiresIn: MAILED_CODE_TTL_SECONDS })
      : refuse("too_many_mails", 429);

  /** The device that signed a request with its key, instead of a session. */
  const signedBy = async (req: HonoRequest): Promise<string | null> => {
    const [scheme, given] = (req.header("authorization") ?? "").split(" ");
    const [publicKey = "", issued, signature = ""] = (given ?? "").split(".");
    const url = new URL(req.url);
    const proof = { publicKey, issuedAt: Number(issued), signature };
    const message = requestMessage({
      ...proof,
      method: req.method,
      path: url.pathname + url.search,
      body: await req.text(),
    });
    const isGenuine =
      scheme === DEVICE_SCHEME &&
      isPublicKey(publicKey) &&
      Number.isSafeInteger(proof.issuedAt) &&
      provesPossession(message, proof, now());
    return isGenuine ? publicKey : null;
  };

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
    const opened = await openPairing(
      pool,
      { ...proof, ip: getIP(c.req.raw, auth.options) },
      new Date(now()),
    );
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
    const look = () =>
      pairingState(
        pool,
        readCode(c.req.param("code")),
        body.output.secret,
        new Date(now()),
      );
    const state = await look();
    if (!state) return noPairing();
    if (state.status === "waiting") return c.json({ status: "waiting" });
    const { address } = body.output;
    const userId = state.user.id;
    if (address) {
      // It lists itself once it can be reached.
      await enterDevice(pool, {
        ...state.computer,
        address,
        userId,
        sessionId: null,
      });
      // Somebody refused it just now.
      if (!(await look())) {
        await removeFromCircle(pool, userId, state.computer.publicKey);
        return noPairing();
      }
    } else {
      const computer = await registerComputer(pool, {
        ...state.computer,
        userId,
        max: MAX_COMPUTERS_PER_ACCOUNT,
      });
      if (!computer) return fail("too_many_computers", 409);
    }
    return c.json({ status: "allowed", user: state.user });
  });

  app.post("/v1/pairings/:code/refuse", async (c) => {
    const code = readCode(c.req.param("code"));
    const result = await refusePairing(pool, code, new Date(now()));
    if (!result) return noPairing();
    return result === "too_late" ? refuse(result, 409) : c.body(null, 204);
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
    const device = await signedBy(c.req);
    if (device === null) return fail("invalid_proof", 401);
    c.set("device", device);
    await next();
  });

  app.post("/v1/circle/ask", async (c) => {
    const body = v.safeParse(askBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const publicKey = c.get("device");
    const { name } = body.output;
    const asked = await ask(
      pool,
      { ...body.output, publicKey },
      new Date(now()),
    );
    if (asked === null) return fail("unauthenticated", 401);
    const { userId, isAgain, expiresAt } = asked;
    // After a wrong code the user is there already.
    if (deps.pusher && !isAgain) {
      const push = {
        title: "Add a new device?",
        text: `Enter the code shown on ${name}.`,
        data: { kind: "let-in", key: publicKey, name },
        id: publicKey,
        expiresAt,
      };
      deps.background(
        tellOthers(pool, deps.pusher, { userId, publicKey }, push),
      );
    }
    return c.json({ expiresIn: ASK_TTL_SECONDS });
  });

  app.get("/v1/circle/ask", async (c) => {
    const heard = await hearAnswer(pool, c.get("device"), new Date(now()));
    return heard ? c.json(heard) : unknown();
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

  // Only from a device that was let in: a notification says who wants in.
  app.put("/v1/circle/push", async (c) => {
    const body = v.safeParse(pushBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    if (!(await hasKey(pool, c.get("userId"), c.req.header(PASS_HEADER))))
      return refuse("not_let_in", 403);
    await setPushAddress(pool, c.get("device"), body.output);
    return c.body(null, 204);
  });

  app.get("/v1/circle/box", async (c) => {
    const known = Number(c.req.query("version") ?? 0);
    const circle = await readCircle(
      pool,
      c.get("userId"),
      c.get("device"),
      Number.isSafeInteger(known) ? known : 0,
      c.req.header(PASS_HEADER),
      new Date(now()),
    );
    return c.json(circle);
  });

  app.put("/v1/circle/box", async (c) => {
    const body = v.safeParse(boxBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    const { code, ...next } = body.output;
    const userId = c.get("userId");
    if (code !== undefined) {
      const problem = await checkCode(
        pool,
        userId,
        "start-over",
        code,
        new Date(now()),
      );
      if (problem) return refuse(problem, 400);
    }
    const result = await writeCircle(pool, {
      ...next,
      userId,
      from: c.get("device"),
      pass: c.req.header(PASS_HEADER),
      isStartingOver: code !== undefined,
    });
    if (result === "outdated") return refuse(result, 409);
    return result === "not_let_in" ? refuse(result, 403) : c.body(null, 204);
  });

  // Sends the code that a device without the key needs to make a new box.
  app.post("/v1/circle/start-over", async (c) => {
    return mailed(c.get("userId"), "start-over");
  });

  app.post("/v1/circle/answer", async (c) => {
    const body = v.safeParse(answerBody, await c.req.json().catch(() => null));
    if (!body.success) return fail("invalid_request", 400);
    if (!(await hasKey(pool, c.get("userId"), c.req.header(PASS_HEADER))))
      return refuse("not_let_in", 403);
    const { answer, ...asked } = body.output;
    const isHeard = await answerAsking(
      pool,
      {
        ...asked,
        text: answer,
        userId: c.get("userId"),
      },
      new Date(now()),
    );
    return isHeard ? c.body(null, 204) : unknown();
  });

  // ---- everything below needs a session. What an account consists of, its
  // computers manage too: they are in it by their key alone, and that of the
  // box.

  app.use("/v1/*", async (c, next) => {
    if (c.req.path.startsWith("/v1/circle/")) return next();
    if (
      c.req.header("authorization")?.startsWith(`${DEVICE_SCHEME} `) &&
      /^\/v1\/(computers|devices)(\/|$)/.test(c.req.path)
    ) {
      const device = await signedBy(c.req);
      if (device === null) return fail("invalid_proof", 401);
      const userId = await accountOf(pool, device);
      if (userId === null) return fail("unauthenticated", 401);
      if (!(await hasKey(pool, userId, c.req.header(PASS_HEADER))))
        return refuse("not_let_in", 403);
      c.set("userId", userId);
      c.set("sessionId", null);
      c.set("device", device);
      return next();
    }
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

  // The computer lists itself when it gets into the account. It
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
    if (!isOwn(c, publicKey)) return refuse("not_let_in", 403);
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

  // Puts a device into the account that somebody signed in to on it. From here
  // on it asks for itself. A phone is in as long as its session lasts; a
  // computer needs none, whatever program on it the user signs in with.
  app.put("/v1/devices/:publicKey", async (c) => {
    const publicKey = c.req.param("publicKey");
    const body = v.safeParse(enterBody, await c.req.json().catch(() => null));
    if (!isPublicKey(publicKey) || !body.success) {
      return fail("invalid_request", 400);
    }
    const { name, kind, address, isTied, ...rest } = body.output;
    const userId = c.get("userId");
    const proof = { userId, publicKey, ...rest };
    if (!provesPossession(computerRegistrationMessage(proof), proof, now()))
      return fail("invalid_proof", 400);
    const sessionId = c.get("sessionId");
    if (!sessionId) return fail("unauthenticated", 401);
    await enterDevice(pool, {
      publicKey,
      address,
      name,
      kind,
      userId,
      sessionId: isTied ? sessionId : null,
    });
    return c.body(null, 204);
  });

  // For apps up to 0.6: from the computer, or from any phone that is
  // signed in. Removing what is not there is not an error.
  app.delete("/v1/computers/:publicKey", async (c) => {
    const publicKey = c.req.param("publicKey");
    if (!isOwn(c, publicKey)) return refuse("not_let_in", 403);
    await removeComputer(pool, c.get("userId"), publicKey);
    return c.body(null, 204);
  });

  // Deletes the account, with a code of its own from the email.
  app.post("/v1/account/delete-code", (c) =>
    mailed(c.get("userId"), "delete-account"),
  );

  app.delete("/v1/account", async (c) => {
    const body = v.safeParse(
      v.object({ code: text(10) }),
      await c.req.json().catch(() => null),
    );
    if (!body.success) return fail("invalid_request", 400);
    const userId = c.get("userId");
    const problem = await checkCode(
      pool,
      userId,
      "delete-account",
      body.output.code,
      new Date(now()),
    );
    if (problem) return refuse(problem, 400);
    await deleteAccount(pool, userId);
    return c.body(null, 204);
  });

  // For the page: which computer waits with a code, and what to do with it.
  app.get("/v1/pairings/:code", async (c) => {
    const code = readCode(c.req.param("code"));
    const computer = await waitingComputer(
      pool,
      code,
      c.get("userId"),
      new Date(now()),
    );
    return computer ? c.json(computer) : noPairing();
  });

  app.post("/v1/pairings/:code/allow", async (c) => {
    const code = readCode(c.req.param("code"));
    const allowed = await allowPairing(
      pool,
      code,
      c.get("userId"),
      new Date(now()),
    );
    return allowed ? c.json(allowed) : noPairing();
  });

  app.get("/v1/devices", async (c) => {
    const devices = await listDevices(
      pool,
      c.get("userId"),
      c.get("sessionId") ?? c.get("device"),
    );
    return c.json({ devices } satisfies DeviceList);
  });

  // Signs that device out. It gets no new credentials from here on; a
  // connection it already has ends when its last credential expires.
  app.delete("/v1/devices/:id", async (c) => {
    const id = c.req.param("id");
    // Apps that are too old to share keys only know sessions.
    const isOldWay = c.get("sessionId") && !isPublicKey(id);
    if (
      !isOldWay &&
      !(await hasKey(pool, c.get("userId"), c.req.header(PASS_HEADER)))
    )
      return refuse("not_let_in", 403);
    await (isPublicKey(id) ? removeFromCircle : removeDevice)(
      pool,
      c.get("userId"),
      id,
    );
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
