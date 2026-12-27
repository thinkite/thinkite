import type { ModelInfo } from "@opencode/client";
import { formatModelRef } from "./model-ref.ts";

// The order and choice of models a picker starts with, the same on the
// desktop and the phone.

/** opencode desktop's provider order; the rest follow by name. */
const POPULAR_PROVIDERS = [
  "opencode-go",
  "opencode",
  "anthropic",
  "github-copilot",
  "openai",
  "google",
  "openrouter",
  "vercel",
];

const SIX_MONTHS = 1000 * 60 * 60 * 24 * 30 * 6;

export function providerRank(id: string): number {
  const index = POPULAR_PROVIDERS.indexOf(id);
  return index < 0 ? POPULAR_PROVIDERS.length : index;
}

export const refOf = (m: ModelInfo) => formatModelRef(m.providerID, m.id);

export const isFreeModel = (m: ModelInfo) =>
  m.providerID === "opencode" && (m.cost[0]?.input ?? 0) === 0;

/** A model's name without the "(latest)" some carry. */
export const displayName = (m: ModelInfo) =>
  m.name.replace("(latest)", "").trim();

/** A special edition of another model in the list: gpt-6-luna-healthcare or
 *  glm-5.3-fast, but not claude-opus-5-5, which is a version of its own. */
const isEditionOf = (m: ModelInfo, other: ModelInfo) =>
  m.providerID === other.providerID &&
  m.family === other.family &&
  m.id.startsWith(`${other.id}-`) &&
  /^[a-z]/.test(m.id.slice(other.id.length + 1));

/**
 * Refs shown by default: per provider, the newest model of each family
 * (free and paid twins apart) released in the last six months. Special
 * editions often come later than the model itself, and don't count.
 */
export function newestOfFamilies(
  models: readonly ModelInfo[],
  now = Date.now(),
): Set<string> {
  const newest = new Map<string, ModelInfo>();
  for (const m of models) {
    if (Math.abs(now - m.time.released) >= SIX_MONTHS) continue;
    const key = `${m.providerID}:${m.family ?? m.id}:${isFreeModel(m)}`;
    const current = newest.get(key);
    if (current !== undefined && m.time.released <= current.time.released)
      continue;
    if (models.some((other) => isEditionOf(m, other))) continue;
    newest.set(key, m);
  }
  return new Set([...newest.values()].map(refOf));
}
