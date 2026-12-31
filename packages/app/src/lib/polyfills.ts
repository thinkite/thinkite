/**
 * What the RN/Hermes runtime lacks. First, Web Crypto polyfills.
 *
 * Import this FIRST in app/_layout.tsx (before anything else) so the
 * standards-based crypto globals exist before any consumer touches them —
 * `@noble/ed25519` identity key gen and client's message ids.
 *
 * Why global rather than calling expo-crypto at each call site: those
 * call sites live inside libraries we don't control.
 * `crypto.getRandomValues` / `crypto.randomUUID` are Web Crypto platform
 * standards present in browsers / Node 19+ / Deno / Bun; Hermes is the
 * outlier, so we polyfill to match the contract libraries expect — exactly
 * what `react-native-get-random-values` does for `getRandomValues`.
 */
import "react-native-get-random-values"; // installs global.crypto.getRandomValues
import * as Crypto from "expo-crypto";
import { PluralRules } from "./plural-rules";

// react-native-get-random-values installs `getRandomValues` but NOT
// `randomUUID`. Back the missing half with expo-crypto's RFC4122 v4
// generator (guarded so we never clobber a real implementation).
const cryptoGlobal = globalThis as unknown as {
  crypto?: { randomUUID?: () => string };
};
if (
  cryptoGlobal.crypto !== undefined &&
  typeof cryptoGlobal.crypto.randomUUID !== "function"
) {
  cryptoGlobal.crypto.randomUUID = Crypto.randomUUID;
}

// Hermes has no Intl.PluralRules, which Lingui asks for the form of a counted
// word.
if (typeof Intl.PluralRules !== "function")
  Object.assign(Intl, { PluralRules });
