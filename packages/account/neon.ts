// How the account service runs on Neon; applied with `bun run deploy`.
// The values come from `.env.production`, which is not committed. The
// database needs no entry: Neon hands the function its DATABASE_URL.

import { defineConfig } from "@neon/config/v1";

const fromEnv = (name: string) => ({
  value: process.env[name],
  required: true as const,
});

export default defineConfig({
  functions: {
    account: {
      name: "Account service",
      source: "src/function.ts",
      env: {
        BETTER_AUTH_URL: fromEnv("BETTER_AUTH_URL"),
        BETTER_AUTH_SECRET: fromEnv("BETTER_AUTH_SECRET"),
        CONNECT_SIGNING_KEY: fromEnv("CONNECT_SIGNING_KEY"),
        EMAIL_MODE: fromEnv("EMAIL_MODE"),
        EMAIL_FROM: fromEnv("EMAIL_FROM"),
        RESEND_API_KEY: fromEnv("RESEND_API_KEY"),
        // Left out, nobody can sign in with Google.
        ...(process.env.GOOGLE_CLIENT_ID
          ? {
              GOOGLE_CLIENT_ID: fromEnv("GOOGLE_CLIENT_ID"),
              GOOGLE_CLIENT_SECRET: fromEnv("GOOGLE_CLIENT_SECRET"),
            }
          : {}),
        // Left out, nobody can sign in with Apple.
        ...(process.env.APPLE_KEY
          ? {
              APPLE_CLIENT_ID: fromEnv("APPLE_CLIENT_ID"),
              APPLE_TEAM_ID: fromEnv("APPLE_TEAM_ID"),
              APPLE_KEY_ID: fromEnv("APPLE_KEY_ID"),
              APPLE_KEY: fromEnv("APPLE_KEY"),
            }
          : {}),
        // Left out, nobody gets notifications.
        ...(process.env.APNS_KEY
          ? {
              APNS_KEY: fromEnv("APNS_KEY"),
              APNS_KEY_ID: fromEnv("APNS_KEY_ID"),
              APNS_TEAM_ID: fromEnv("APNS_TEAM_ID"),
            }
          : {}),
        // Left out, the service has no review account.
        ...(process.env.REVIEW_EMAIL
          ? {
              REVIEW_EMAIL: fromEnv("REVIEW_EMAIL"),
              REVIEW_CODE: fromEnv("REVIEW_CODE"),
            }
          : {}),
      },
      customDomains: ["account.thinkite.dev"],
    },
  },
});
