import { useSelector } from "@tanstack/react-store";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { type AccountState, createAccount } from "./account";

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

const scheme = Constants.expoConfig?.scheme;
const APP_URL = `${Array.isArray(scheme) ? scheme[0] : scheme}://sign-in`;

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
  appUrl: APP_URL,
  async browse(url) {
    const end = await WebBrowser.openAuthSessionAsync(url, APP_URL);
    return end.type === "success" ? end.url : null;
  },
});

export function useAccount<T>(select: (state: AccountState) => T): T {
  return useSelector(account.state, select);
}

/**
 * Mounted once, in the root layout: reads the stored sign-in, then the
 * list of computers now and whenever the app comes back to the foreground, so
 * a computer that was signed out elsewhere is gone from here too.
 */
export function useAccountSync(): void {
  useEffect(() => {
    const refresh = () => {
      // A failure keeps the last list; the connection says what is wrong.
      account.refresh().catch(() => undefined);
    };
    void account.load().then(refresh);
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    return () => sub.remove();
  }, []);
}

/** What to tell the user about a failed account step. */
export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
