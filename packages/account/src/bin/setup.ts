// Prepares local development: writes `.env.local` with fresh secrets if
// there is none, and prints the public key a computer must trust to accept
// credentials from this local service. Run with `bun run setup`.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSigner } from "../signing.ts";

const path = join(import.meta.dirname, "..", "..", ".env.local");

if (!existsSync(path)) {
  const lines = [
    "# Local development only. Written by `bun run setup`; not committed.",
    "DATABASE_URL=postgres://thinkite:thinkite@127.0.0.1:54319/thinkite_account",
    "BETTER_AUTH_URL=http://localhost:8787",
    "WEB_URL=http://localhost:5173",
    `BETTER_AUTH_SECRET=${randomBytes(32).toString("base64url")}`,
    `CONNECT_SIGNING_KEY=${randomBytes(32).toString("base64url")}`,
    "EMAIL_MODE=console",
    "",
  ];
  writeFileSync(path, lines.join("\n"), { mode: 0o600 });
  console.log("wrote .env.local");
}

const seed = readFileSync(path, "utf8").match(
  /^CONNECT_SIGNING_KEY=(.+)$/m,
)?.[1];
if (!seed) throw new Error(".env.local has no CONNECT_SIGNING_KEY");

console.log(
  [
    "",
    "For a local desktop app to accept this service's credentials, start it with:",
    "",
    `  THINKITE_ACCOUNT_KEYS=${createSigner(seed.trim()).publicKey}`,
    "",
  ].join("\n"),
);
