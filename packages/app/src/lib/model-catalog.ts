import {
  displayName,
  newestOfFamilies,
  providerRank,
  refOf,
  type ModelInfo,
} from "@thinkite/oc-client";

// How the model picker lays out the catalog, after the desktop's
// (packages/desktop/src/components/chat/ModelPicker.tsx): providers in opencode desktop's order, then by name; by default
// only the newest model of each family from the last six months, the
// current one always; a search looks through everything.

/** Search text without case, spaces or apostrophes: a pinyin keyboard
 *  reports Latin letters it is still composing split into syllables
 *  ("o'pu's", "o pu s"), and model names space their words freely. */
const searchKey = (s: string) => s.toLowerCase().replace(/[\s']/g, "");

export interface ModelSection {
  providerID: string;
  title: string;
  models: ModelInfo[];
}

/**
 * The picker's sections. With an empty `query`, the newest of each family
 * plus `current` (and models with no release date); otherwise every model
 * whose name or provider contains the query.
 */
export function modelSections(
  models: readonly ModelInfo[],
  providers: ReadonlyMap<string, string>,
  current: string | null,
  query: string,
  now = Date.now(),
): ModelSection[] {
  const q = searchKey(query);
  const latest = q === "" ? newestOfFamilies(models, now) : null;
  const byProvider = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const provider = providers.get(m.providerID) ?? m.providerID;
    const shown =
      latest === null
        ? searchKey(displayName(m)).includes(q) ||
          searchKey(provider).includes(q)
        : refOf(m) === current ||
          latest.has(refOf(m)) ||
          !Number.isFinite(m.time.released) ||
          m.time.released === 0;
    if (!shown) continue;
    const group = byProvider.get(m.providerID) ?? [];
    group.push(m);
    byProvider.set(m.providerID, group);
  }
  const title = (id: string) => providers.get(id) ?? id;
  return [...byProvider]
    .sort(
      ([a], [b]) =>
        providerRank(a) - providerRank(b) || title(a).localeCompare(title(b)),
    )
    .map(([providerID, group]) => ({
      providerID,
      title: title(providerID),
      models: group.sort((a, b) =>
        displayName(a).localeCompare(displayName(b)),
      ),
    }));
}
