import { focusManager, QueryClient } from "@tanstack/react-query";

// Server state the bus doesn't push — the repository of a session's folder,
// the model catalog, what Settings shows — cached by key, so a screen that
// mounts again (each session screen is keyed by its id) shows the last
// answer while it reads again instead of starting empty. Sessions, their
// messages and their requests are pushed, and live in the client store.
export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 0, retry: 1 } },
});

// Query reads again when the page becomes visible, but switching apps
// leaves an Electron window visible; window focus is the signal here.
focusManager.setEventListener((setFocused) => {
  const onFocus = () => setFocused(true);
  const onBlur = () => setFocused(false);
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  return () => {
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onBlur);
  };
});

/**
 * Keys of the reads about the service's providers, accounts and models, all
 * under `["catalog", computer]`: they change only when the bus says so (lib/oc), so
 * they never go stale on their own.
 */
export const catalogKeys = {
  all: (computer: string | null) => ["catalog", computer] as const,
  models: (computer: string | null) => ["catalog", computer, "models"] as const,
  defaultModel: (computer: string | null, directory: string) =>
    ["catalog", computer, "default-model", directory] as const,
  integrations: (computer: string | null) =>
    ["catalog", computer, "integrations"] as const,
};

/** Read every catalog query again (a provider was connected, say). */
export const invalidateCatalog = (computer: string | null) =>
  queryClient.invalidateQueries({ queryKey: catalogKeys.all(computer) });

/** Keys of the reads about MCP servers, skills and commands, all under `["extensions"]`: read
 *  again on the bus's config, MCP and skill events (lib/oc). */
export const extensionKeys = {
  all: (computer: string | null) => ["extensions", computer] as const,
  mcp: (computer: string | null) => ["extensions", computer, "mcp"] as const,
  skills: (computer: string | null) =>
    ["extensions", computer, "skills"] as const,
  /** What the composer suggests in a folder. */
  suggestions: (computer: string | null, directory: string) =>
    ["extensions", computer, "suggestions", directory] as const,
};

export const invalidateExtensions = (computer: string | null) =>
  queryClient.invalidateQueries({ queryKey: extensionKeys.all(computer) });

/** The attached service's identity and version, on two pages of Settings. */
export const serviceInfoKey = ["service", "info"] as const;

/** Keys of the repository reads, all under `["vcs", directory]`. */
export const vcsKeys = {
  all: (directory: string) => ["vcs", directory] as const,
  info: (directory: string) => ["vcs", directory, "info"] as const,
  diff: (directory: string, context?: number) =>
    ["vcs", directory, "diff", "branch", context ?? null] as const,
};
