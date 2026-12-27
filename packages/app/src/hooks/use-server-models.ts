import { useQuery } from "@tanstack/react-query";
import { formatModelRef, type ModelInfo } from "@thinkite/client";
import { getClient } from "@/lib/client";
import { useComputerClient } from "@/lib/computer-client-context";

/**
 * The models the user's server offers (its connected providers),
 * minus disabled and deprecated ones, by name. Empty while offline.
 */
export function useServerModels(): ModelInfo[] {
  const { connectionStatus } = useComputerClient();
  const { data } = useQuery({
    queryKey: ["serverModels"],
    queryFn: async () => {
      const models = await getClient().listModels();
      return models
        .filter((m) => m.enabled && m.status !== "deprecated")
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    enabled: connectionStatus === "online",
    staleTime: 5 * 60_000,
  });
  return data ?? [];
}

/** Provider id → display name, for the model picker's sections. Empty
 *  while offline. */
export function useServerProviders(): ReadonlyMap<string, string> {
  const { connectionStatus } = useComputerClient();
  const { data } = useQuery({
    queryKey: ["serverProviders"],
    queryFn: async () => {
      const providers = await getClient().listProviders();
      return new Map(providers.map((p) => [p.id, p.name]));
    },
    enabled: connectionStatus === "online",
    staleTime: 5 * 60_000,
  });
  return data ?? EMPTY;
}
const EMPTY: ReadonlyMap<string, string> = new Map();

/**
 * The model a session in `directory` runs on when it names none (the
 * project's configured model, else the user's), as a `providerID/modelID`
 * ref. Null while loading, offline or with no directory.
 */
export function useServerDefaultModel(
  directory: string | undefined,
): string | null {
  const { connectionStatus } = useComputerClient();
  const { data } = useQuery({
    queryKey: ["serverDefaultModel", directory],
    queryFn: async () => {
      const m = await getClient().defaultModel(directory);
      return m ? formatModelRef(m.providerID, m.id) : null;
    },
    enabled: connectionStatus === "online" && directory !== undefined,
    staleTime: 5 * 60_000,
  });
  return data ?? null;
}
