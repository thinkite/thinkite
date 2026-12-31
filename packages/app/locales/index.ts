import { i18n } from "@lingui/core";
import { messages as en } from "./en.po";
import { messages as zh } from "./zh.po";

// The languages the app comes in (src/lib/language.ts).

export type Locale = "en" | "zh";

/** What the user chose: a language, or that of the phone. */
export type Language = "system" | Locale;

i18n.load({ en, zh });

export const isLocale = (value: unknown): value is Locale =>
  value === "en" || value === "zh";
