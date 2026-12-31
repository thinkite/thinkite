import { i18n } from "@lingui/core";
import { messages as en } from "./en.po";
import { messages as zh } from "./zh.po";

// The languages the app comes in, for the window (src/lib/language.ts) and
// for the main process (server/index.ts). Both load every catalog at once:
// they are small and come from the disk.

export const LOCALES = ["en", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

/** What the user chose: a language, or that of the system. */
export type Language = "system" | Locale;

i18n.load({ en, zh });

export const isLocale = (value: unknown): value is Locale =>
  LOCALES.some((locale) => locale === value);

/** The one to show: the choice, else the first of the system's languages
 *  that the app has, whatever its region or script. */
export function localeFor(
  language: Language,
  system: readonly string[],
): Locale {
  if (language !== "system") return language;
  return system.map((tag) => tag.split("-", 1)[0]).find(isLocale) ?? "en";
}
