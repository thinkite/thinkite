// A whole service for one test file, against a real Postgres: its own
// schema (dropped afterwards), a mailer that keeps the codes instead of
// sending them, and a sign-in helper. Not used outside tests.

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createApp } from "../app.ts";
import {
  type AuthDeps,
  authOptions,
  createAuth,
  type ReviewAccount,
} from "../auth.ts";
import { migrate } from "../db.ts";
import type { OtpPurpose } from "../email.ts";
import type { Push, PushAddress, Pusher } from "../push.ts";
import { tellOfSignIn } from "../sign-in-notice.ts";
import { createSigner } from "../signing.ts";

/** Tests that need Postgres run only when this is set (`bun run test:db`
 *  sets it to the `db:up` database). */
export const TEST_DATABASE_URL = process.env.ACCOUNT_TEST_DATABASE_URL;

const BASE = "http://localhost:8787";
/** The web app. */
export const WEB = "http://web.example";

const APPLE = {
  clientId: "apple-client",
  team: "TEAM",
  keyId: "KEY",
  signingKey: generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};
const GOOGLE = { clientId: "google-client", clientSecret: "google-secret" };

export interface TestService {
  app: ReturnType<typeof createApp>;
  pool: pg.Pool;
  signer: ReturnType<typeof createSigner>;
  /** Every code "sent", oldest first. */
  sent: Array<{ email: string; otp: string; purpose?: OtpPurpose }>;
  /** Every notification, oldest first. */
  pushed: Array<{ to: PushAddress; push: Push }>;
  /** Addresses that Apple does not know any more. */
  gone: Set<string>;
  /** Controls the clock the `/v1` routes see. */
  clock: { now: number | null };
  /** A request from a fresh IP address, optionally signed in. */
  request(
    path: string,
    init?: {
      method?: string;
      body?: unknown;
      token?: string;
      ip?: string;
      origin?: string;
      userAgent?: string;
    },
  ): Promise<Response>;
  /** Serve it on a port of this machine, for programs. */
  listen(): Promise<{ url: string; close(): void }>;
  /** Sign in (creating the account if new); returns the session token. */
  signIn(
    email: string,
    userAgent?: string,
  ): Promise<{ token: string; userId: string; email: string }>;
  close(): Promise<void>;
}

let ipCounter = 0;
/** A new address per call, so per-IP limits never couple two requests
 *  that a test did not mean to couple. */
export const freshIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

export async function makeTestService(
  over: { failSending?: boolean; reviewAccount?: ReviewAccount } = {},
): Promise<TestService> {
  if (!TEST_DATABASE_URL) throw new Error("ACCOUNT_TEST_DATABASE_URL not set");
  const schema = `test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`create schema ${schema}`);
  const pool = new pg.Pool({
    connectionString: TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
  });

  const sent: TestService["sent"] = [];
  const pushed: TestService["pushed"] = [];
  const gone: TestService["gone"] = new Set();
  const pusher: Pusher = {
    async send(to, push) {
      pushed.push({ to, push });
      return !gone.has(to.token);
    },
  };
  const authDeps: AuthDeps = {
    pool,
    baseUrl: BASE,
    secret: randomBytes(32).toString("base64url"),
    mailer: {
      async send(email, otp, purpose) {
        if (over.failSending) throw new Error("mail server unreachable");
        sent.push({ email, otp, ...(purpose && { purpose }) });
      },
    },
    ...(over.reviewAccount ? { reviewAccount: over.reviewAccount } : {}),
    clientIpHeaders: ["x-forwarded-for"],
    google: GOOGLE,
    apple: APPLE,
    webUrl: WEB,
    trustedOrigins: [WEB],
    onSignIn: (session) => void tellOfSignIn(session, { pool, pusher }),
    log: () => {},
  };
  await migrate(pool, authOptions(authDeps));

  const signer = createSigner(randomBytes(32).toString("base64url"));
  const clock: TestService["clock"] = { now: null };
  const app = createApp({
    auth: createAuth(authDeps),
    pool,
    signer,
    webUrl: WEB,
    mailer: authDeps.mailer,
    apple: APPLE,
    reviewAccount: over.reviewAccount ?? null,
    now: () => clock.now ?? Date.now(),
  });

  const request: TestService["request"] = (path, init = {}) =>
    Promise.resolve(
      app.request(`${BASE}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: {
          "content-type": "application/json",
          origin: init.origin ?? BASE,
          "x-forwarded-for": init.ip ?? freshIp(),
          ...(init.userAgent ? { "user-agent": init.userAgent } : {}),
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );

  return {
    app,
    pool,
    signer,
    sent,
    pushed,
    gone,
    clock,
    request,
    async listen() {
      const server = createServer(async (req, res) => {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(part as Buffer);
        const answer = await app.request(`${BASE}${req.url}`, {
          method: req.method ?? "GET",
          // The platform adds the address.
          headers: {
            ...(req.headers as Record<string, string>),
            "x-forwarded-for": freshIp(),
          },
          ...(parts.length ? { body: Buffer.concat(parts) } : {}),
        });
        res.writeHead(answer.status, Object.fromEntries(answer.headers));
        res.end(Buffer.from(await answer.arrayBuffer()));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as AddressInfo;
      return {
        url: `http://127.0.0.1:${port}`,
        close: () => void server.close(),
      };
    },
    async signIn(email, userAgent) {
      // Tests sign in more often than people.
      await pool.query("delete from sent_mail where email = $1", [email]);
      const asked = await request("/api/auth/email-otp/send-verification-otp", {
        body: { email, type: "sign-in" },
      });
      if (asked.status !== 200) {
        throw new Error(`sending a code failed: ${asked.status}`);
      }
      const otp = sent.findLast((mail) => mail.email === email)?.otp;
      const res = await request("/api/auth/sign-in/email-otp", {
        body: { email, otp },
        ...(userAgent && { userAgent }),
      });
      const token = res.headers.get("set-auth-token");
      const body = (await res.json()) as { user?: { id: string } };
      if (res.status !== 200 || !token || !body.user) {
        throw new Error(`sign-in failed: ${res.status}`);
      }
      return { token, userId: body.user.id, email };
    },
    async close() {
      await pool.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    },
  };
}
