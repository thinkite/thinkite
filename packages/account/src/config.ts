import type { AppleClient } from "./apple.ts";
import type { GoogleClient, ReviewAccount } from "./auth.ts";
import { consoleMailer, type OtpMailer, resendMailer } from "./email.ts";
import { applePusher, consolePusher, type Pusher } from "./push.ts";

/**
 * Everything the service reads from its environment.
 *
 *   DATABASE_URL         Postgres connection string
 *   BETTER_AUTH_URL      public origin of the service
 *   BETTER_AUTH_SECRET   Better Auth's secret (32+ random bytes)
 *   CONNECT_SIGNING_KEY  Ed25519 seed that signs connect credentials,
 *                        base64url of 32 bytes
 *   WEB_URL              the web app, which has the page for adding a
 *                        computer; default https://app.thinkite.dev
 *   EMAIL_MODE           `resend` (default) or `console`
 *   RESEND_API_KEY       \ required unless EMAIL_MODE=console
 *   EMAIL_FROM           /
 *   GOOGLE_CLIENT_ID     \ optional, both or neither: for signing in
 *   GOOGLE_CLIENT_SECRET / with Google
 *   APPLE_CLIENT_ID      \ optional, all or none, for signing in with
 *   APPLE_TEAM_ID        | Apple: the Services ID, the team, and the key
 *   APPLE_KEY_ID         | (the whole .p8 file)
 *   APPLE_KEY            /
 *   APNS_KEY             \ optional, all or none: Apple's key for
 *   APNS_KEY_ID          | notifications (the whole .p8 file), its id, and
 *   APNS_TEAM_ID         / the team it belongs to
 *   REVIEW_EMAIL         \ optional, both or neither: the account App
 *   REVIEW_CODE          / Review signs in to, and its fixed code
 *   CLIENT_IP_HEADER     header carrying the client IP, default
 *                        x-forwarded-for
 *   TRUSTED_ORIGINS      comma-separated extra origins for Better Auth
 */
export interface AccountConfig {
  databaseUrl: string;
  baseUrl: string;
  webUrl: string;
  authSecret: string;
  signingKey: string;
  mailer: OtpMailer;
  /** Null if nobody can sign in with Google. */
  google: GoogleClient | null;
  /** Null if nobody can sign in with Apple. */
  apple: AppleClient | null;
  /** Null if nobody gets notifications. */
  pusher: Pusher | null;
  reviewAccount: ReviewAccount | null;
  clientIpHeaders: string[];
  trustedOrigins: string[];
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Printing codes to the log is opt-in: a deployment that merely forgot
 * its email settings must fail to start, not sign people in from logs.
 */
function mailerFrom(env: Env): OtpMailer {
  const mode = env.EMAIL_MODE?.trim() || "resend";
  if (mode === "console") return consoleMailer();
  if (mode === "resend") {
    return resendMailer({
      apiKey: required(env, "RESEND_API_KEY"),
      from: required(env, "EMAIL_FROM"),
    });
  }
  throw new Error(`EMAIL_MODE must be "resend" or "console", got "${mode}"`);
}

/** A .p8 file. Its line breaks may be written as \n. */
const keyFrom = (env: Env, name: string) =>
  required(env, name).replaceAll("\\n", "\n");

function pusherFrom(env: Env): Pusher | null {
  const names = ["APNS_KEY", "APNS_KEY_ID", "APNS_TEAM_ID"];
  if (!names.some((name) => env[name]?.trim()))
    return env.EMAIL_MODE?.trim() === "console" ? consolePusher() : null;
  return applePusher({
    signingKey: keyFrom(env, "APNS_KEY"),
    keyId: required(env, "APNS_KEY_ID"),
    team: required(env, "APNS_TEAM_ID"),
  });
}

function googleFrom(env: Env): GoogleClient | null {
  if (!env.GOOGLE_CLIENT_ID?.trim() && !env.GOOGLE_CLIENT_SECRET?.trim())
    return null;
  return {
    clientId: required(env, "GOOGLE_CLIENT_ID"),
    clientSecret: required(env, "GOOGLE_CLIENT_SECRET"),
  };
}

function appleFrom(env: Env): AppleClient | null {
  const names = ["CLIENT_ID", "TEAM_ID", "KEY_ID", "KEY"];
  if (!names.some((name) => env[`APPLE_${name}`]?.trim())) return null;
  return {
    clientId: required(env, "APPLE_CLIENT_ID"),
    team: required(env, "APPLE_TEAM_ID"),
    keyId: required(env, "APPLE_KEY_ID"),
    signingKey: keyFrom(env, "APPLE_KEY"),
  };
}

function reviewAccountFrom(env: Env): ReviewAccount | null {
  if (!env.REVIEW_EMAIL?.trim() && !env.REVIEW_CODE?.trim()) return null;
  // Better Auth lowercases the address before it asks for a code.
  const email = required(env, "REVIEW_EMAIL").toLowerCase();
  const code = required(env, "REVIEW_CODE");
  // The apps' code field takes nothing else.
  if (!/^\d{6}$/.test(code)) throw new Error("REVIEW_CODE must be 6 digits");
  return { email, code };
}

export function readConfig(env: Env): AccountConfig {
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    baseUrl: required(env, "BETTER_AUTH_URL"),
    webUrl: env.WEB_URL?.trim() || "https://app.thinkite.dev",
    authSecret: required(env, "BETTER_AUTH_SECRET"),
    signingKey: required(env, "CONNECT_SIGNING_KEY"),
    mailer: mailerFrom(env),
    google: googleFrom(env),
    apple: appleFrom(env),
    pusher: pusherFrom(env),
    reviewAccount: reviewAccountFrom(env),
    clientIpHeaders: [env.CLIENT_IP_HEADER?.trim() || "x-forwarded-for"],
    trustedOrigins: (env.TRUSTED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
}
