import { createAtom } from "@tanstack/store";
import type { Language } from "../../locales";

// Client-side preferences, kept in localStorage like opencode desktop keeps
// its own (the service has no place for them). One atom, so every view that
// reads a pref re-renders when settings change it.

export interface Prefs {
  /** The first page is done with: a key was added, or the user skipped it. */
  welcomed: boolean;
  /** So is the page after it: the user signed in, or skipped it. */
  offeredSignIn: boolean;
  appearance: {
    /** Color mode; "system" follows the OS. */
    mode: "system" | "light" | "dark";
  };
  language: Language;
  models: {
    /** `providerID/modelID` refs the user hid from the picker. */
    hidden: string[];
    /** Refs the user showed although they are not the latest of their family. */
    shown: string[];
    /** Refs picked last, latest first. */
    recent: string[];
  };
  sidebar: {
    /** Hidden entirely; the window's top row then offers to bring it back. */
    collapsed: boolean;
    /** In pixels. */
    width: number;
  };
  infoPanel: {
    /** The session panel's cards shown as their one-line summary. */
    closed: string[];
  };
}

const KEY = "thinkite:prefs";
const DEFAULTS: Prefs = {
  welcomed: false,
  offeredSignIn: false,
  appearance: { mode: "system" },
  language: "system",
  models: { hidden: [], shown: [], recent: [] },
  sidebar: { collapsed: false, width: 256 },
  infoPanel: { closed: ["context"] },
};

function load(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return {
      ...DEFAULTS,
      ...parsed,
      appearance: { ...DEFAULTS.appearance, ...parsed.appearance },
      models: { ...DEFAULTS.models, ...parsed.models },
      sidebar: { ...DEFAULTS.sidebar, ...parsed.sidebar },
      infoPanel: { ...DEFAULTS.infoPanel, ...parsed.infoPanel },
    };
  } catch {
    return DEFAULTS;
  }
}

export const prefs = createAtom<Prefs>(load());

export function updatePrefs(update: (current: Prefs) => Prefs): void {
  prefs.set(update);
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs.get()));
  } catch {
    // Private mode: the change still holds for this run.
  }
}

/** Whether the dialog that adds an API key is open: the composer opens it
 *  while there is no model to send to. */
export const addKeyOpen = createAtom(false);

/** Whether the composer's menu of models is open. */
export const modelMenuOpen = createAtom(false);

/** Whether the settings dialog is open (⌘, or the sidebar's gear). */
export const settingsOpen = createAtom(false);

export type SettingsPage = "general" | "devices" | "about";

/** The settings page shown. */
export const settingsPage = createAtom<SettingsPage>("general");

/** What the page of the devices led to: a part of one computer's settings,
 *  and there maybe one provider. */
export interface DeviceSettings {
  computer: string | null;
  part: "models" | "extensions";
  provider?: string;
}
export const deviceSettings = createAtom<DeviceSettings | null>(null);

/** Whether the dialog that finds a chat is open (⌘K). */
export const searchOpen = createAtom(false);

/** Open settings, on `page` when given. */
export function openSettings(
  page?: SettingsPage,
  settings: DeviceSettings | null = null,
): void {
  if (page !== undefined) settingsPage.set(page);
  deviceSettings.set(settings);
  settingsOpen.set(true);
}
