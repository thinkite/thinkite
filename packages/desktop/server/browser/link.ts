// How Thinkite's server reaches the user's browser: it reads this file next to
// its own `service.json` whenever the agent wants a tab there. So only the
// server on this computer can, and no file means that the app isn't running.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { registryPath } from "../thinkite/registry";

const linkPath = () => join(dirname(registryPath()), "browser.json");

/** `address` is null while the user doesn't let agents use their browser. */
export function writeLink(address: string | null): void {
  const file = linkPath();
  mkdirSync(dirname(file), { recursive: true });
  // Gone first: `mode` counts for a new file only.
  rmSync(file, { force: true });
  const link = address === null ? { allowed: false } : { address };
  writeFileSync(file, JSON.stringify(link), { mode: 0o600 });
}

export function removeLink(): void {
  rmSync(linkPath(), { force: true });
}
