import type { IntegrationInfo } from "@thinkite/oc-client";

// What Settings › Providers shows, worked out from the service's integration
// list. The page works like DeepSeek Harness's Models settings: pick a
// provider, paste its API key. Kept apart from the view so it can be tested
// on plain data.

type Method = IntegrationInfo["methods"][number];
export type KeyMethod = Extract<Method, { type: "key" }>;
type ExternalMethod = Extract<Method, { type: "external" }>;
type Connection = IntegrationInfo["connections"][number];
export type Account = Extract<Connection, { type: "credential" }>;

/** The providers one can add, in the order they are listed. Kimi and GLM have
 *  separate addresses, with separate keys, inside and outside China. */
const OFFERED: Readonly<
  Record<string, { name?: string; about: string; keys: string }>
> = {
  "opencode-go": {
    about: "A subscription for open coding models",
    keys: "https://opencode.ai/auth",
  },
  anthropic: {
    about: "Claude models",
    keys: "https://platform.claude.com/settings/keys",
  },
  openai: {
    about: "GPT models",
    keys: "https://platform.openai.com/api-keys",
  },
  google: {
    about: "Gemini models",
    keys: "https://aistudio.google.com/apikey",
  },
  deepseek: {
    about: "DeepSeek models",
    keys: "https://platform.deepseek.com/api_keys",
  },
  moonshotai: {
    name: "Kimi",
    about: "Kimi models, with a key from platform.kimi.ai",
    keys: "https://platform.kimi.ai/console/api-keys",
  },
  "moonshotai-cn": {
    name: "Kimi (China)",
    about: "Kimi models, with a key from platform.kimi.com",
    keys: "https://platform.kimi.com/console/api-keys",
  },
  zai: {
    name: "GLM (Z.AI)",
    about: "GLM models, with a key from z.ai",
    keys: "https://z.ai/manage-apikey/apikey-list",
  },
  zhipuai: {
    name: "GLM (Zhipu AI, China)",
    about: "GLM models, with a key from bigmodel.cn",
    keys: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
  },
  openrouter: {
    about: "Models of many providers with one key",
    keys: "https://openrouter.ai/settings/keys",
  },
  vercel: {
    about: "Models of many providers with one key",
    keys: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys",
  },
};

/** What the provider is called here: the name its users know it by. */
export function nameOf(integration: IntegrationInfo): string {
  return OFFERED[integration.id]?.name ?? integration.name;
}

/** What one gets from the provider, in a few words. */
export function aboutOf(integration: IntegrationInfo): string | null {
  return OFFERED[integration.id]?.about ?? null;
}

/** The page where the provider hands out API keys, if we know it. */
export function keysPage(integration: IntegrationInfo): string | null {
  return OFFERED[integration.id]?.keys ?? null;
}

/** Providers the user added by their address have IDs of this kind. */
const CUSTOM = "custom-";

export const isCustom = (integration: IntegrationInfo): boolean =>
  integration.id.startsWith(CUSTOM);

/** A free ID for a provider the user calls `name`. */
export function customId(name: string, taken: readonly string[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const id = `${CUSTOM}${slug || "provider"}`;
  let free = id;
  for (let n = 2; taken.includes(free); n++) free = `${id}-${n}`;
  return free;
}

/** How the provider takes an API key: its own key method (some ask for an
 *  account name or URL beside the key), or a plain key when it lists none. */
export function keyMethod(integration: IntegrationInfo): KeyMethod {
  return (
    integration.methods.find((m): m is KeyMethod => m.type === "key") ?? {
      type: "key",
    }
  );
}

/** The login outside opencode the provider uses instead of an API key, as
 *  Claude Agent uses Claude Code's; null for a provider that takes a key. */
export function externalMethod(
  integration: IntegrationInfo,
): ExternalMethod | null {
  if (integration.methods.some((m) => m.type === "key")) return null;
  return (
    integration.methods.find(
      (m): m is ExternalMethod => m.type === "external",
    ) ?? null
  );
}

/** What the service's latest check of the active login found wrong. */
export function loginProblem(integration: IntegrationInfo): string | null {
  return integration.connections[0]?.status?.message ?? null;
}

/** The environment variable the service found the key in, if any. */
export function envDetected(integration: IntegrationInfo): string | null {
  const env = integration.connections.find((c) => c.type === "env");
  return env?.type === "env" ? env.name : null;
}

/** Stored credentials; the service lists the active one first. */
export function accountsOf(integration: IntegrationInfo): Account[] {
  return integration.connections.filter(
    (c): c is Account => c.type === "credential",
  );
}

/** One added by its address may work without a key. */
export function isConnected(integration: IntegrationInfo): boolean {
  return integration.connections.length > 0 || isCustom(integration);
}

/** How a connected provider is connected, as a short badge. */
export function sourceLabel(integration: IntegrationInfo): string {
  if (isCustom(integration)) return "Custom";
  const first = integration.connections[0];
  if (first === undefined) return "Config";
  if (first.type === "env") return "Environment";
  if (first.method === "oauth") return "Signed in";
  if (first.method === "key") return "API key";
  return "External";
}

const byName = (a: IntegrationInfo, b: IntegrationInfo) =>
  nameOf(a).localeCompare(nameOf(b));

/** Configured providers: OpenCode Go first, then by name. */
export function connectedOf(
  all: readonly IntegrationInfo[],
): IntegrationInfo[] {
  return all
    .filter(isConnected)
    .sort(
      (a, b) =>
        Number(b.id === "opencode-go") - Number(a.id === "opencode-go") ||
        byName(a, b),
    );
}

/** The offered providers that are not connected yet. */
export function addableOf(all: readonly IntegrationInfo[]): IntegrationInfo[] {
  return Object.keys(OFFERED).flatMap(
    (id) => all.find((i) => i.id === id && !isConnected(i)) ?? [],
  );
}
