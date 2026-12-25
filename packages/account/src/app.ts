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
import type { Pool } from "pg";
import * as v from "valibot";
import type { Auth } from "./auth.ts";
import {
  hasComputer,
  listComputers,
  listDevices,
  registerComputer,
  removeComputer,
  removeDevice,
} from "./db.ts";
import type { CredentialSigner } from "./signing.ts";

/** An account lists at most this many computers. Far above real use; it
 *  only bounds what one account can store. */
export const MAX_COMPUTERS_PER_ACCOUNT = 20;

export interface AppDeps {
  auth: Auth;
  pool: Pool;
  signer: CredentialSigner;
  now?: () => number;
}

type Env = { Variables: { userId: string; sessionId: string } };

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

/** A base64url-encoded raw 32-byte key, in its one canonical spelling. */
function isPublicKey(value: string): boolean {
  const raw = Buffer.from(value, "base64url");
  return raw.length === 32 && raw.toString("base64url") === value;
}

function provesPossession(
  proof: {
    userId: string;
    publicKey: string;
    issuedAt: number;
    signature: string;
  },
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
      Buffer.from(computerRegistrationMessage(proof)),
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
  const { auth, pool, signer } = deps;
  const now = deps.now ?? Date.now;
  const app = new Hono<Env>();

  const fail = (code: AccountApiErrorCode, status: 400 | 401 | 404 | 409) =>
    Response.json({ error: code } satisfies AccountApiError, { status });

  app.get("/health", (c) => c.text("ok"));

  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  app.use("/v1/*", async (c, next) => {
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
    if (!provesPossession(proof, now())) return fail("invalid_proof", 400);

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

  // From the computer when the switch goes off, or from any signed-in
  // device that wants it gone. Removing what is not there is not an error.
  app.delete("/v1/computers/:publicKey", async (c) => {
    await removeComputer(pool, c.get("userId"), c.req.param("publicKey"));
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
