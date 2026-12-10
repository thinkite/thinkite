// Whether remote control is on for this host, and for which account.
//
// $THINKITE_HOME/remote-control.json exists exactly while remote control
// is on; it names the one account allowed in. Turning remote control off,
// or signing out, removes it. A file that cannot be read counts as off —
// the host fails closed rather than guessing an owner.

import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as v from "valibot";

export interface RemoteControlState {
  /** Account user id that turned remote control on. */
  ownerId: string;
}

const FILE_NAME = "remote-control.json";

const fileSchema = v.object({
  version: v.literal(1),
  ownerId: v.pipe(v.string(), v.minLength(1)),
});

export function loadRemoteControlState(
  home: string,
): RemoteControlState | null {
  const path = join(home, FILE_NAME);
  if (!existsSync(path)) return null;
  try {
    const file = v.parse(fileSchema, JSON.parse(readFileSync(path, "utf8")));
    return { ownerId: file.ownerId };
  } catch {
    return null;
  }
}

export function saveRemoteControlState(
  home: string,
  state: RemoteControlState,
): void {
  const path = join(home, FILE_NAME);
  const tmp = `${path}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ version: 1, ownerId: state.ownerId }, null, 2)}\n`,
    { mode: 0o600 },
  );
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function clearRemoteControlState(home: string): void {
  rmSync(join(home, FILE_NAME), { force: true });
}
