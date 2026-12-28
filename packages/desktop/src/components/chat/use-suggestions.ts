import {
  keepPreviousData,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import { client } from "@/lib/client";
import { current } from "@/lib/computers";
import { extensionKeys } from "@/lib/query";
import type { Mention, Token } from "./composer-parts";

// What the composer suggests, after opencode desktop (v2.1.2, MIT): `@`
// offers skills and subagents, then files and folders matching the query
// (the service's fuzzy search); `/` at the start of the message offers the
// service's commands (`/review …`), then the app's own.

/** A command the app runs itself, such as /new. */
export interface Builtin {
  name: string;
  description: string;
  run: () => void;
}

export interface Suggestion {
  kind: "skill" | "agent" | "file" | "folder" | "command";
  /** What it puts in the text. */
  label: string;
  detail?: string | undefined;
  mention?: Mention;
  builtin?: Builtin;
}

export const listsQuery = (directory: string) =>
  queryOptions({
    queryKey: extensionKeys.suggestions(current.id, directory),
    queryFn: async () => {
      const [agents, skills, commands] = await Promise.all([
        client.listAgents(directory),
        client.listSkills(directory),
        client.listCommands(directory),
      ]);
      return { agents, skills, commands };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

const matches = (query: string, ...texts: string[]) =>
  texts.some((t) => t.toLowerCase().includes(query.toLowerCase()));

const MAX_PATHS = 50;

export function useSuggestions(
  directory: string | null,
  token: Token | null,
  builtins: readonly Builtin[],
): Suggestion[] {
  const { data: lists } = useQuery({
    ...listsQuery(directory ?? ""),
    enabled: directory !== null,
  });
  const query = token?.query ?? "";
  const searches = token?.kind === "mention" && query !== "";
  const { data: paths } = useQuery({
    queryKey: ["find-files", directory, query],
    queryFn: () => client.findFiles(directory as string, query, MAX_PATHS),
    enabled: directory !== null && searches,
    // The last matches stay until the next ones are in.
    placeholderData: keepPreviousData,
    gcTime: 0,
  });
  if (token === null) return [];
  if (token.kind === "command")
    return [
      ...(lists?.commands ?? []).map((c) => ({
        kind: "command" as const,
        label: `/${c.name}`,
        detail: c.description,
      })),
      ...builtins.map((builtin) => ({
        kind: "command" as const,
        label: `/${builtin.name}`,
        detail: builtin.description,
        builtin,
      })),
    ].filter((s) => matches(query, s.label.slice(1)));
  return [
    ...(lists?.skills ?? [])
      .filter((s) => matches(query, s.id, s.name))
      .map((s) => ({
        kind: "skill" as const,
        label: `@${s.id}`,
        detail: s.description,
        mention: { kind: "skill" as const, id: s.id },
      })),
    ...(lists?.agents ?? [])
      .filter((a) => !a.hidden && a.mode !== "primary")
      .filter((a) => matches(query, a.name))
      .map((a) => ({
        kind: "agent" as const,
        label: `@${a.name}`,
        detail: a.description,
        mention: { kind: "agent" as const, name: a.name },
      })),
    ...(searches ? (paths ?? []) : [])
      // The folder itself comes back as "/"; it's not a mention.
      .filter((p) => p.path.replace(/\/+$/, "") !== "")
      .map((p) => ({
        kind: p.type === "directory" ? ("folder" as const) : ("file" as const),
        label: `@${p.path}`,
        mention: { kind: "file" as const, path: p.path },
      })),
  ];
}
