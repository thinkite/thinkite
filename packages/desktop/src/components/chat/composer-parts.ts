import { t } from "@lingui/core/macro";
import type {
  PromptFile,
  PromptParts,
  SessionMessageInfo,
} from "@thinkite/client";

// What the composer sends besides its text, after opencode desktop's
// `composer/request.ts` (v2.1.2, MIT): an @-picked file goes as a `file://`
// URI the service reads, a subagent or skill by name, each with the span of
// the text that names it; a pasted or dropped image or PDF goes inline as a
// `data:` URI.

/** Something an @ pick put in the text, keyed there by its `@…` value. */
export type Mention =
  | { kind: "file"; path: string }
  | { kind: "agent"; name: string }
  | { kind: "skill"; id: string };

/** An image or PDF waiting in the composer. */
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  /** `data:<mime>;base64,…` */
  dataUrl: string;
}

/** A message as the composer holds it. */
export interface Draft {
  text: string;
  files: Attachment[];
  /** What each `@…` in the text names. */
  mentions: ReadonlyMap<string, Mention>;
}

export interface QueuedMessage extends Draft {
  id: string;
}

type UserMessage = Extract<SessionMessageInfo, { type: "user" }>;

/** A sent message back as a draft, its files and mentions with it. */
export function draftOf(message: UserMessage): Draft {
  const mentions = new Map<string, Mention>();
  const files: Attachment[] = [];
  for (const [i, file] of (message.files ?? []).entries()) {
    if (file.mention !== undefined)
      mentions.set(file.mention.text, {
        kind: "file",
        path: file.mention.text.slice(1),
      });
    else if (file.source.type === "inline")
      files.push({
        id: `${message.id}:${i}`,
        name: file.name ?? t`File`,
        mime: file.mime,
        dataUrl: `data:${file.mime};base64,${file.data}`,
      });
  }
  for (const { name, mention } of message.agents ?? [])
    if (mention !== undefined)
      mentions.set(mention.text, { kind: "agent", name });
  for (const { id, mention } of message.skills ?? [])
    if (mention !== undefined)
      mentions.set(mention.text, { kind: "skill", id });
  return { text: message.text, files, mentions };
}

/** What a word being typed asks suggestions for: `@…` anywhere, `/…` while
 *  it is all the message says. `start` is where the word begins. */
export type Token = {
  kind: "mention" | "command";
  query: string;
  start: number;
};

export function tokenAt(text: string, caret: number): Token | null {
  const before = text.slice(0, caret);
  const command = /^\/(\S*)$/.exec(before);
  if (command !== null && !/\s/.test(text))
    return { kind: "command", query: command[1] as string, start: 0 };
  const mention = /(?:^|\s)@(\S*)$/.exec(before);
  if (mention === null) return null;
  const query = mention[1] as string;
  return { kind: "mention", query, start: caret - query.length - 1 };
}

/** Inline types opencode desktop sends; the service decodes up to 20 MiB. */
export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];
export const PDF_TYPE = "application/pdf";
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** `file://` URI of `path` (relative to `directory` unless absolute). */
export function fileUri(directory: string, path: string): string {
  const absolute = path.startsWith("/")
    ? path
    : `${directory.replace(/\/+$/, "")}/${path}`;
  return `file://${absolute.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * The parts for `text`: every whole-word occurrence of a picked mention,
 * with its span, plus the attachments. A mention whose text was edited away
 * sends nothing.
 */
export function buildParts(
  text: string,
  mentions: ReadonlyMap<string, Mention>,
  directory: string,
  attachments: readonly Attachment[],
): PromptParts {
  const files: PromptFile[] = [];
  const agents: NonNullable<PromptParts["agents"]>[number][] = [];
  const skills: NonNullable<PromptParts["skills"]>[number][] = [];
  for (const [value, mention] of mentions) {
    for (const start of occurrences(text, value)) {
      const span = { start, end: start + value.length, text: value };
      if (mention.kind === "file")
        files.push({
          uri: fileUri(directory, mention.path),
          name: mention.path.split("/").filter(Boolean).at(-1) ?? mention.path,
          mention: span,
        });
      else if (mention.kind === "agent")
        agents.push({ name: mention.name, mention: span });
      else skills.push({ id: mention.id, mention: span });
    }
  }
  for (const a of attachments) files.push({ uri: a.dataUrl, name: a.name });
  return { files, agents, skills };
}

/** Starts of `value` in `text` bounded by whitespace or the ends. */
function occurrences(text: string, value: string): number[] {
  const out: number[] = [];
  if (value === "") return out;
  for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
    const before = i === 0 ? "" : text[i - 1];
    const after = text[i + value.length] ?? "";
    if (!/\S/.test(before ?? "") && !/\S/.test(after)) out.push(i);
  }
  return out;
}

/** `text` cut where it names a mention. */
export function splitMentions(
  text: string,
  mentions: Iterable<string>,
): { text: string; isMention: boolean }[] {
  const found = [...mentions]
    .flatMap((value) => occurrences(text, value).map((at) => ({ at, value })))
    // Of two at one place, the longer.
    .sort((a, b) => a.at - b.at || b.value.length - a.value.length);
  const parts: { text: string; isMention: boolean }[] = [];
  let end = 0;
  for (const { at, value } of found) {
    if (at < end) continue;
    if (at > end) parts.push({ text: text.slice(end, at), isMention: false });
    parts.push({ text: value, isMention: true });
    end = at + value.length;
  }
  if (end < text.length)
    parts.push({ text: text.slice(end), isMention: false });
  return parts;
}

/** `/name args` → its parts; null when the text isn't a slash command. */
export function parseSlash(
  text: string,
): { name: string; args: string } | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (match === null) return null;
  return { name: match[1] as string, args: (match[2] ?? "").trim() };
}
