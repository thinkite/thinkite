import { i18n } from "@lingui/core";
import { localeFor } from "../../locales";
import { isDesktopShell } from "./desktop-shell";
import { prefs } from "./prefs";

// The language chosen in settings, or the system's.

/** The packaged window always says it is English: Chromium's own texts come
 *  in that language alone. The main process knows better. */
async function systemLanguages(): Promise<readonly string[]> {
  if (!isDesktopShell) return navigator.languages;
  try {
    const res = await fetch("/api/language", {
      signal: AbortSignal.timeout(1_000),
    });
    return (await res.json()) as string[];
  } catch {
    return navigator.languages;
  }
}

/** Sets the language, and follows the setting from then on. The first page
 *  waits for it. */
export async function startLanguage(): Promise<void> {
  const system = await systemLanguages();
  const apply = () => {
    const locale = localeFor(prefs.get().language, system);
    if (locale === i18n.locale) return;
    i18n.activate(locale);
    document.documentElement.lang = locale === "zh" ? "zh-CN" : locale;
    // The tray menu and the system's dialogs follow (server/index.ts).
    if (isDesktopShell)
      void fetch(`/api/language?locale=${locale}`, { method: "POST" }).catch(
        () => {},
      );
  };
  apply();
  prefs.subscribe(apply);
}
