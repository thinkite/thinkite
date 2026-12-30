import {
  type AccountApiError,
  type AccountApiErrorCode,
  COMPUTER_KINDS,
  type Computer,
  type ComputerList,
  type DeviceList,
  computerRegistrationMessage,
  type IssuedCredential,
} from "@thinkite/protocol";
import { getIP } from "better-auth/api";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import type { Pool } from "pg";
import * as v from "valibot";
import { type AppleClient, appleTokens, revokeAtApple } from "./apple.ts";
import type { Auth, ReviewAccount } from "./auth.ts";
import { beginSignIn, SIGN_IN_PATH } from "./browser-sign-in.ts";
import {
  accountOf,
  deleteAccount,
  forgetComputer,
  hasComputer,
  listComputers,
  listDevices,
  registerComputer,
  removeComputer,
  removeDevice,
} from "./db.ts";
import {
  isPublicKey,
  isSigned,
  provesPossession,
  signedBy,
} from "./device-key.ts";
import type { OtpMailer } from "./email.ts";
import {
  checkDeleteCode,
  DELETE_CODE_TTL_SECONDS,
  mailDeleteCode,
} from "./mailed-code.ts";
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
import { PUSH_APPS, setPushAddress } from "./push.ts";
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
  apple?: AppleClient | null;
  reviewAccount?: ReviewAccount | null;
  now?: () => number;
}

const readJson = (c: Context): Promise<unknown> =>
  c.req.json().catch(() => null);

type Env = {
  Variables: {
    userId: string;
    /** The id of a session, or the key of a computer. */
    device: string;
  };
};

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

const pushBody = v.object({
  app: v.picklist(PUSH_APPS),
  token: v.pipe(v.string(), v.regex(/^[0-9a-f]{64,200}$/i)),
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
  const refuse = (error: string, status: 400 | 429) =>
    Response.json({ error }, { status });
  const noPairing = () =>
    Response.json({ error: "unknown_pairing" }, { status: 404 });

  app.get("/health", (c) => c.text("ok"));

  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  app.get(SIGN_IN_PATH, (c) =>
    beginSignIn(c.req.raw, c.req.param("provider"), auth, webUrl),
  );

  // ---- a computer that is in no account yet (pairing.ts)

  app.post("/v1/pairings", async (c) => {
    const body = v.safeParse(pairingBody, await readJson(c));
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
    if (!opened) return refuse("busy", 429);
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
      v.object({ secret: v.string() }),
      await readJson(c),
    );
    if (!body.success) return fail("invalid_request", 400);
    const state = await pairingState(
      pool,
      readCode(c.req.param("code")),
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
    if (!computer) return fail("too_many_computers", 409);
    return c.json({ status: "allowed", user: state.user });
  });

  app.post("/v1/computers/leave", async (c) => {
    const body = v.safeParse(ownBody, await readJson(c));
    if (!body.success) return fail("invalid_request", 400);
    const proof = body.output;
    if (!provesPossession(computerOwnMessage("leave", proof), proof, now())) {
      return fail("invalid_proof", 400);
    }
    await forgetComputer(pool, proof.publicKey);
    return c.body(null, 204);
  });

  // ---- everything below is for who is in an account: with a session, or as
  // one of its computers, which can do less.

  app.use("/v1/*", async (c, next) => {
    if (
      isSigned(c.req) &&
      /^\/v1\/(devices|push|credentials)(\/|$)/.test(c.req.path)
    ) {
      const computer = await signedBy(c.req, now());
      if (computer === null) return fail("invalid_proof", 401);
      const userId = await accountOf(pool, computer);
      if (userId === null) return fail("unauthenticated", 401);
      c.set("userId", userId);
      c.set("device", computer);
      return next();
    }
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return fail("unauthenticated", 401);
    c.set("userId", session.user.id);
    c.set("device", session.session.id);
    await next();
  });

  app.get("/v1/computers", async (c) => {
    const computers = await listComputers(pool, c.get("userId"));
    return c.json({ computers } satisfies ComputerList);
  });

  // The computer lists itself when somebody signs in on it. It
  // must prove it holds the key it lists: without that, a session could
  // fill its account with keys of computers it has never touched.
  app.put("/v1/computers/:publicKey", async (c) => {
    const publicKey = c.req.param("publicKey");
    const body = v.safeParse(registerBody, await readJson(c));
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

  // For apps up to 0.6. Removing what is not there is not an error.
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
    const devices = await listDevices(pool, c.get("userId"), c.get("device"));
    return c.json({ devices } satisfies DeviceList);
  });

  // Signs that device out. It gets no new credentials from here on; a
  // connection it already has ends when its last credential expires.
  app.delete("/v1/devices/:id", async (c) => {
    const id = c.req.param("id");
    const remove = isPublicKey(id) ? removeComputer : removeDevice;
    await remove(pool, c.get("userId"), id);
    return c.body(null, 204);
  });

  // Where Apple reaches the app of the device that asks.
  app.put("/v1/push", async (c) => {
    const body = v.safeParse(pushBody, await readJson(c));
    if (!body.success) return fail("invalid_request", 400);
    await setPushAddress(pool, c.get("userId"), c.get("device"), body.output);
    return c.body(null, 204);
  });

  // Deletes the account, with a code of its own from the email.
  app.post("/v1/account/delete-code", async (c) =>
    (await mailDeleteCode(pool, c.get("userId"), deps, new Date(now())))
      ? c.json({ expiresIn: DELETE_CODE_TTL_SECONDS })
      : refuse("too_many_mails", 429),
  );

  app.delete("/v1/account", async (c) => {
    const body = v.safeParse(
      v.object({ code: v.pipe(v.string(), v.maxLength(10)) }),
      await readJson(c),
    );
    if (!body.success) return fail("invalid_request", 400);
    const { code } = body.output;
    const userId = c.get("userId");
    const problem = await checkDeleteCode(pool, userId, code, new Date(now()));
    if (problem) return refuse(problem, 400);
    const { apple } = deps;
    const tokens = apple ? await appleTokens(pool, userId) : [];
    await deleteAccount(pool, userId);
    for (const token of tokens)
      await revokeAtApple(apple!, token).catch((err: unknown) =>
        console.error(`[account] a sign-in with Apple goes on: ${err}`),
      );
    return c.body(null, 204);
  });

  // A device asks to be let into one of the account's computers. The
  // check that matters here is the list: a computer removed from it gets
  // no new credentials, so it is unreachable once the last one expires.
  app.post("/v1/credentials", async (c) => {
    const body = v.safeParse(credentialBody, await readJson(c));
    if (
      !body.success ||
      !isPublicKey(body.output.host) ||
      !isPublicKey(body.output.client) ||
      // A computer asks for itself, and for nobody else.
      (isSigned(c.req) && body.output.client !== c.get("device"))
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
