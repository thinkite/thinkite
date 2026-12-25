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
      },
      customDomains: ["account.thinkite.dev"],
    },
  },
});
