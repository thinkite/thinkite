import pg from "pg";
import { createApp } from "./app.ts";
import { type AuthDeps, createAuth } from "./auth.ts";
import type { AccountConfig } from "./config.ts";
import { tellOfSignIn } from "./sign-in-notice.ts";
import { createSigner } from "./signing.ts";

/** The service wired from its configuration: one pool, one signer, one
 *  fetch handler. */
export function createService(
  config: AccountConfig,
  options: { background?: AuthDeps["background"] } = {},
) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const authDeps: AuthDeps = {
    pool,
    baseUrl: config.baseUrl,
    secret: config.authSecret,
    mailer: config.mailer,
    google: config.google,
    apple: config.apple,
    webUrl: config.webUrl,
    reviewAccount: config.reviewAccount,
    clientIpHeaders: config.clientIpHeaders,
    trustedOrigins: [config.webUrl, ...config.trustedOrigins],
    ...(options.background ? { background: options.background } : {}),
    onSignIn(session) {
      const told = tellOfSignIn(session, { ...config, pool });
      // Away from Neon the process waits for it anyway.
      options.background?.(told);
    },
  };
  const signer = createSigner(config.signingKey);
  const app = createApp({
    auth: createAuth(authDeps),
    pool,
    signer,
    webUrl: config.webUrl,
    mailer: config.mailer,
    apple: config.apple,
    reviewAccount: config.reviewAccount,
  });
  return { app, pool, authDeps, signer };
}
