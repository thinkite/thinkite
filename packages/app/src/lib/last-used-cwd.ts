import * as SecureStore from "expo-secure-store";
import { account } from "./account-instance";

/**
 * Persistent "last-used cwd" — the path the user most recently picked
 * or opened on THIS device, for the computer the app is on. Drives the
 * new-session screen's default cwd so users don't have to repick every
 * time.
 *
 * Why client-side (not server-side):
 *   - Multi-device semantics: each iOS should remember its own user's
 *     current focus; merging across devices on the computer would force
 *     a single shared "recent" that's wrong on both.
 *   - Decouples "current intent" (a UX concept) from "session activity"
 *     (a record-keeping concept). Computer's recentCwds stays the
 *     candidate LIST for the picker; client's lastUsedCwd is the
 *     DEFAULT selection out of that list.
 *   - Works around a known V0 gap: sidecode-created sessions don't
 *     bump their metadata `lastActivityAt` on each turn (see
 *     sidecode-sessions.ts), so server's recentCwds[0] is stale for
 *     active sidecode sessions. The client value, set on each send /
 *     session open, stays fresh.
 *   - Survives computer restart; lost only on iOS reinstall — at which
 *     point the new-session screen falls back to server's
 *     recentCwds[0] (still a sensible default).
 *
 * SecureStore vs AsyncStorage: SecureStore is overkill from a sensitivity
 * standpoint (cwd isn't a secret), but it's simpler for a single
 * scalar value than pulling in AsyncStorage just for this, and we
 * already use SecureStore elsewhere for the sign-in.
 */

/** A path means something on one computer only. Its key (base64url) fits
 *  what SecureStore allows in a name. */
function keyFor(): string | null {
  const computer = account.state.get().selected;
  return computer && `thinkite.lastUsedCwd.${computer.publicKey}`;
}

export async function getLastUsedCwd(): Promise<string | null> {
  const key = keyFor();
  return key === null ? null : SecureStore.getItemAsync(key);
}

export async function setLastUsedCwd(cwd: string): Promise<void> {
  const key = keyFor();
  if (key !== null) await SecureStore.setItemAsync(key, cwd);
}

/** Dev helper — wipes the persisted entry so the next read returns
 *  null. Used by the drawer's "Clear last cwd" __DEV__ button to test
 *  the brand-new-install placeholder state without reinstalling. */
export async function clearLastUsedCwd(): Promise<void> {
  const key = keyFor();
  if (key !== null) await SecureStore.deleteItemAsync(key);
}
