import { consoleMailer, type OtpMailer, resendMailer } from "./email.ts";

/**
 * Everything the service reads from its environment.
 *
 *   DATABASE_URL         Postgres connection string
 *   BETTER_AUTH_URL      public origin of the service
 *   BETTER_AUTH_SECRET   Better Auth's secret (32+ random bytes)
 *   CONNECT_SIGNING_KEY  Ed25519 seed that signs connect credentials,
 *                        base64url of 32 bytes
 *   EMAIL_MODE           `resend` (default) or `console`
 *   RESEND_API_KEY       \ required unless EMAIL_MODE=console
 *   EMAIL_FROM           /
 *   CLIENT_IP_HEADER     header carrying the client IP, default
 *                        x-forwarded-for
 *   TRUSTED_ORIGINS      comma-separated extra origins for Better Auth
 */
export interface AccountConfig {
  databaseUrl: string;
  baseUrl: string;
  authSecret: string;
  signingKey: string;
  mailer: OtpMailer;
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

export function readConfig(env: Env): AccountConfig {
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    baseUrl: required(env, "BETTER_AUTH_URL"),
    authSecret: required(env, "BETTER_AUTH_SECRET"),
    signingKey: required(env, "CONNECT_SIGNING_KEY"),
    mailer: mailerFrom(env),
    clientIpHeaders: [env.CLIENT_IP_HEADER?.trim() || "x-forwarded-for"],
    trustedOrigins: (env.TRUSTED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
}
