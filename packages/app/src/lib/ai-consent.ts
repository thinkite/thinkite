import { createAtom, useSelector } from "@tanstack/react-store";
import * as SecureStore from "expo-secure-store";
import { account, useAccount } from "./account-instance";

// Who agreed, on this phone, that what they send goes to the provider of the
// model (components/ai-data.tsx says what). The App Store asks for it: App
// Review Guidelines, 5.1.2(i). Another account on the phone is asked again.
//
// Read at once, like the language: the first screen depends on it.

/** Raise the version to ask everybody again, once the answer covers less than
 *  what is sent. */
const KEY = "thinkite.ai-consent.v1";

const KEYCHAIN = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

function stored(): string | null {
  try {
    return SecureStore.getItem(KEY, KEYCHAIN);
  } catch {
    return null;
  }
}

const agreedBy = createAtom<string | null>(stored());

/** Whether the signed-in user agreed. */
export function useAgreedToAi(): boolean {
  const userId = useAccount((s) => s.user?.id);
  const agreed = useSelector(agreedBy, (id) => id);
  return userId !== undefined && agreed === userId;
}

export function agreeToAi(): void {
  const userId = account.state.get().user?.id;
  if (userId === undefined) return;
  agreedBy.set(userId);
  // Not kept: asked again when the app next starts.
  SecureStore.setItemAsync(KEY, userId, KEYCHAIN).catch(() => undefined);
}

/** Nothing more is sent from this phone until the user agrees again. Rejects
 *  if it would only last until the app next starts. */
export async function withdrawFromAi(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY, KEYCHAIN);
  agreedBy.set(null);
}
