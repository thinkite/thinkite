import { createAtom } from "@tanstack/react-store";
import type { Draft } from "@/components/chat/composer-parts";

/** Text on its way into a chat's composer, from outside it: an undone
 *  message, a fork's, a first message that could not be sent. */
export interface HandedDraft {
  draft: Draft;
  /** Why it is back, if something went wrong. */
  error?: string;
}

/** By session id; `NEW_CHAT` for the page that starts one. */
export const handedDrafts = createAtom<Readonly<Record<string, HandedDraft>>>(
  {},
);
export const NEW_CHAT = "new";

export function handDraft(to: string, draft: Draft, error?: string): void {
  handedDrafts.set((all) => ({
    ...all,
    [to]: { draft, ...(error !== undefined ? { error } : {}) },
  }));
}

/** The composer has it. */
export function draftTaken(to: string): void {
  handedDrafts.set(({ [to]: _, ...rest }) => rest);
}

export const textDraft = (text: string): Draft => ({
  text,
  files: [],
  mentions: new Map(),
});
