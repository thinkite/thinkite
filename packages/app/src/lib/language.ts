import { i18n } from "@lingui/core";
import { createAtom, useSelector } from "@tanstack/react-store";
import * as SecureStore from "expo-secure-store";
import { Platform, Settings } from "react-native";
import { isLocale, type Language } from "../../locales";

// The language chosen in the settings, or the phone's. Kept where the theme
// is (theme-preference.ts), but read at once: the first screen is in it.

const KEY = "thinkite.language.v1";

/** The first of the phone's languages that the app has, whatever its region
 *  or script. iOS keeps the list among the settings every app can read. */
function systemLocale() {
  const tags: unknown =
    Platform.OS === "ios" ? Settings.get("AppleLanguages") : null;
  return (
    (Array.isArray(tags) ? tags : [])
      .map((tag) => String(tag).split("-", 1)[0])
      .find(isLocale) ?? "en"
  );
}

function stored(): Language {
  try {
    const value = SecureStore.getItem(KEY);
    return isLocale(value) ? value : "system";
  } catch {
    return "system";
  }
}

const language = createAtom<Language>(stored());

function apply(chosen: Language) {
  i18n.activate(chosen === "system" ? systemLocale() : chosen);
}
apply(language.get());

export const useLanguage = () => useSelector(language, (now) => now);

export function setLanguage(chosen: Language): void {
  language.set(chosen);
  apply(chosen);
  void SecureStore.setItemAsync(KEY, chosen);
}
