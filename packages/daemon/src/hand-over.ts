// Up to 0.6 the app itself was what devices connected to, and kept the
// computer's key and the remote control switch in $THINKITE_HOME. The server
// takes both over, so that the computer stays the one the account lists.

import { createPrivateKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where the server keeps them. */
export function remoteFile(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(data, "thinkite", "remote.json");
}

export function handOverIdentity(home: string, file = remoteFile()): void {
  const old = join(home, "identity.ed25519");
  if (existsSync(file) || !existsSync(old)) return;
  const key = createPrivateKey(readFileSync(old, "utf8")).export({
    format: "jwk",
  }).d;
  let owner: string | null = null;
  try {
    // The file is there only while remote control is on.
    const state = readFileSync(join(home, "remote-control.json"), "utf8");
    owner = (JSON.parse(state) as { ownerId?: string }).ownerId || null;
  } catch {
    // Off.
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ key, owner }), {
    mode: 0o600,
    flag: "wx",
  });
}
