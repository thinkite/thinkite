import { useSelector } from "@tanstack/react-store";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { circle } from "../../modules/circle";
import { type AccountState, createAccount } from "./account";
import { loadOrCreateIdentity } from "./identity";

// EXPO_PUBLIC_ACCOUNT_URL points a build at another service: a phone in
// development needs the Mac's address there, localhost being the phone.
const SERVICE_URL =
  process.env.EXPO_PUBLIC_ACCOUNT_URL ||
  (__DEV__ ? "http://localhost:8787" : "https://account.thinkite.dev");

// Not carried to another phone by a backup: that one signs in itself, and
// shows up in the account's device list under its own name.
const KEYCHAIN = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/** The app's account (see account.ts). */
export const account = createAccount({
  serviceUrl: SERVICE_URL,
  storage: {
    get: (key) => SecureStore.getItemAsync(key, KEYCHAIN),
    set: (key, value) => SecureStore.setItemAsync(key, value, KEYCHAIN),
    delete: (key) => SecureStore.deleteItemAsync(key, KEYCHAIN),
  },
  appVersion: Constants.expoConfig?.version ?? "0",
  appId: Constants.expoConfig?.ios?.bundleIdentifier ?? "",
  // Apps no longer get the name the user gave the phone (iOS 16).
  deviceName: Device.modelName ?? "Phone",
  platform: Platform.OS === "ios" ? "iOS" : "Android",
  device: loadOrCreateIdentity,
  circle,
});

export function useAccount<T>(select: (state: AccountState) => T): T {
  return useSelector(account.state, select);
}

/**
 * Mounted once, in the root layout: reads the stored sign-in, then the
 * account's state now and whenever the app comes back to the foreground, so
 * a computer that was signed out elsewhere is gone from here too,
 * and a device that wants to be let in shows up.
 */
export function useAccountSync(): void {
  useEffect(() => {
    const resume = () => {
      // A failure keeps the last list; the connection says what is wrong.
      account.resume().catch(() => undefined);
    };
    void account.load().then(resume);
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") resume();
    });
    return () => sub.remove();
  }, []);
}

/** What to tell the user about a failed account step. */
export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
