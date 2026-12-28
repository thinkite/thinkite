import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  connectedOf,
  displayName,
  formatModelRef,
  refOf,
  type ModelInfo,
  type ModelRef,
} from "@thinkite/client";
import { type Computer, current, useComputer } from "./computers";
import { catalogKeys } from "./query";

// The models the user can send to, and which of them the picker shows: like
// opencode, the newest model of each family released in the last six months
// unless the user showed or hid models in settings.

export interface ModelList {
  models: ModelInfo[];
  /** Provider id → display name. */
  providers: Map<string, string>;
}

/** The models the user's connected providers offer. One read shared by every
 *  composer (lib/query), read again when the catalog changes; the last list
 *  stays on screen until the new one is in. */
export const modelsQuery = ({ id, client }: Computer) =>
  queryOptions({
    queryKey: catalogKeys.models(id),
    queryFn: async (): Promise<ModelList> => {
      const [providers, models] = await Promise.all([
        client.listProviders(),
        client.listModels(),
      ]);
      return {
        providers: new Map(providers.map((p) => [p.id, p.name])),
        models: models.filter((m) => m.enabled && m.status !== "deprecated"),
      };
    },
    // Only this window's computer says when they change.
    staleTime: id === current.id ? Number.POSITIVE_INFINITY : 0,
  });

/** What the providers of a computer are, and which are connected. */
export const integrationsQuery = ({ id, client }: Computer) =>
  queryOptions({
    queryKey: catalogKeys.integrations(id),
    queryFn: () => client.listIntegrations(),
  });

/** Those models; null while loading. */
export function useModels(): ModelList | null {
  return useQuery(modelsQuery(useComputer())).data ?? null;
}

/**
 * Whether there is nothing to send a message to: no provider is connected
 * and no model came another way (settings, the environment). A connected
 * provider is enough by itself, since its models may be missing only because
 * the catalog could not be read, offline. Undefined while loading, null when
 * the service cannot say.
 */
export function useNeedsKey(): boolean | null | undefined {
  const computer = useComputer();
  const models = useQuery(modelsQuery(computer));
  const providers = useQuery(integrationsQuery(computer));
  if (models.isPending || providers.isPending) return undefined;
  if (models.data === undefined || providers.data === undefined) return null;
  return (
    models.data.models.length === 0 && connectedOf(providers.data).length === 0
  );
}

/**
 * The model a session in `directory` runs on when it names none, as a
 * `providerID/modelID` ref; null while loading or with no directory. A
 * project can configure its own; a new provider can change the user's
 * default, so it is read again with the catalog.
 */
export function useDefaultModel(directory: string | null): string | null {
  const { id, client } = useComputer();
  const { data } = useQuery({
    queryKey: catalogKeys.defaultModel(id, directory ?? ""),
    queryFn: async () => {
      const m = await client.defaultModel(directory as string);
      return m ? formatModelRef(m.providerID, m.id) : null;
    },
    enabled: directory !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return directory !== null ? (data ?? null) : null;
}

export function isVisible(
  m: ModelInfo,
  latest: ReadonlySet<string>,
  visibility: { hidden: readonly string[]; shown: readonly string[] },
): boolean {
  const ref = refOf(m);
  if (visibility.hidden.includes(ref)) return false;
  if (visibility.shown.includes(ref)) return true;
  if (latest.has(ref)) return true;
  // Models without a release date stay visible.
  return !Number.isFinite(m.time.released) || m.time.released === 0;
}

/** The model `ref` names in the list, if the list has it. */
export function findModel(
  list: ModelList | null,
  ref: string | null,
): ModelInfo | undefined {
  return ref === null ? undefined : list?.models.find((m) => refOf(m) === ref);
}

/** What `model` reads besides text; unknown models get text only. */
export function inputsOf(model: ModelInfo | undefined) {
  const input = model?.capabilities.input ?? [];
  return { image: input.includes("image"), pdf: input.includes("pdf") };
}

/** The name the picker shows for `ref`; its id until the list is in. */
export function modelName(list: ModelList | null, ref: ModelRef): string {
  const model = list?.models.find(
    (m) => m.providerID === ref.providerID && m.id === ref.id,
  );
  return model ? displayName(model) : ref.id;
}
