import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { bearer, emailOTP } from "better-auth/plugins";
import type { Pool } from "pg";
import type { OtpMailer } from "./email.ts";
import { mayMail } from "./mailed-code.ts";
import type { NewSession } from "./sign-in-notice.ts";

/**
 * The account App Review signs in to: its code is always the same one, and
 * is never emailed. Whoever learns or guesses the code is in, so no computer
 * that matters may be listed under it.
 */
export interface ReviewAccount {
  /** Lowercase. */
  email: string;
  /** Six digits. */
  code: string;
}

export interface AuthDeps {
  pool: Pool;
  /** Public origin of the service, e.g. `https://account.thinkite.dev`. */
  baseUrl: string;
  /** Better Auth's secret: signs session tokens and hashes stored codes. */
  secret: string;
  mailer: OtpMailer;
  reviewAccount?: ReviewAccount | null;
  /**
   * Request headers the client IP is read from. Better Auth's per-IP
   * rate limit (3 a minute on the send and sign-in routes) and the one on
   * waiting computers (pairing.ts) go by it, so this has to be right. Only headers the platform sets itself belong here: a header a client
   * can send lets it pick its own rate-limit bucket.
   */
  clientIpHeaders: string[];
  trustedOrigins?: string[];
  /**
   * Keeps work alive after the response on a platform that would
   * otherwise freeze the process (`waitUntil`). Without it the email is
   * sent before the response returns.
   */
  background?: (work: Promise<unknown>) => void;
  /** Hears of every new session. */
  onSignIn?: (session: NewSession) => void;
  log?: (line: string) => void;
}

/**
 * Sign-in is an email address plus a six-digit code sent to it; an
 * unknown address becomes a new account. No passwords. Sessions are
 * bearer tokens, for the desktop and mobile apps.
 */
export function authOptions(deps: AuthDeps) {
  const log = deps.log ?? console.error;
  const review = deps.reviewAccount;
  return {
    baseURL: deps.baseUrl,
    secret: deps.secret,
    database: deps.pool,
    trustedOrigins: deps.trustedOrigins ?? [],
    session: {
      // An app opened at least once in 90 days stays signed in.
      expiresIn: 60 * 60 * 24 * 90,
      updateAge: 60 * 60 * 24,
    },
    rateLimit: { enabled: true, storage: "database" },
    databaseHooks: {
      session: {
        create: { after: async (session) => deps.onSignIn?.(session) },
      },
    },
    hooks: {
      // The limit by IP address does not stop somebody who has many. Each
      // code allows three guesses, so there must not be many for an address.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/email-otp/send-verification-otp") return;
        const email = String(ctx.body?.email);
        if (!(await mayMail(deps.pool, email, "sign-in", new Date())))
          throw new APIError("TOO_MANY_REQUESTS", { code: "TOO_MANY_MAILS" });
      }),
    },
    advanced: {
      // The default, except under a test runner, where Better Auth would
      // skip the check and tests would pass requests production refuses.
      disableOriginCheck: false,
      database: { generateId: "uuid" },
      ipAddress: { ipAddressHeaders: deps.clientIpHeaders },
      ...(deps.background
        ? { backgroundTasks: { handler: deps.background } }
        : {}),
    },
    // The code is only ever used to sign in. The plugin's other flows
    // (password reset, change of address) would send mail this service
    // never means to send.
    disabledPaths: [
      "/email-otp/verify-email",
      "/email-otp/check-verification-otp",
      "/email-otp/request-password-reset",
      "/email-otp/reset-password",
      "/email-otp/request-email-change",
      "/email-otp/change-email",
    ],
    plugins: [
      bearer(),
      emailOTP({
        storeOTP: "hashed",
        // `undefined` means a random code, as for everyone else.
        generateOTP: ({ email }) =>
          email === review?.email ? review.code : undefined,
        async sendVerificationOTP({ email, otp, type }) {
          if (type !== "sign-in" || email === review?.email) return;
          try {
            await deps.mailer.send(email, otp);
          } catch (err) {
            // May run after the response has gone; nobody is left to
            // tell. The user asks for another code.
            log(
              `[account] sending a verification code failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(deps: AuthDeps) {
  return betterAuth(authOptions(deps));
}

export type Auth = ReturnType<typeof createAuth>;
