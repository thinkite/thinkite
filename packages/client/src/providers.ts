import type { CustomProvider, IntegrationInfo } from "./client.ts";

// The model providers one can use, worked out from the service's integration
// list: pick a provider, paste its API key.

type Connection = IntegrationInfo["connections"][number];
type Account = Extract<Connection, { type: "credential" }>;

/** The providers one can add, in the order they are listed. Kimi and GLM have
 *  separate addresses, with separate keys, inside and outside China. */
const OFFERED: Readonly<Record<string, { name?: string; keySite?: string }>> = {
  "opencode-go": {},
  anthropic: {},
  openai: {},
  google: {},
  deepseek: {},
  moonshotai: { name: "Kimi", keySite: "platform.kimi.ai" },
  "moonshotai-cn": { name: "Kimi (China)", keySite: "platform.kimi.com" },
  zai: { name: "GLM (Z.AI)", keySite: "z.ai" },
  zhipuai: { name: "GLM (Zhipu AI, China)", keySite: "bigmodel.cn" },
  openrouter: {},
  vercel: {},
};

/** What the provider is called here: the name its users know it by. */
export function nameOf(integration: IntegrationInfo): string {
  return OFFERED[integration.id]?.name ?? integration.name;
}

/** Where its key is from, for those that have several places. */
export const keySiteOf = (integration: IntegrationInfo): string | undefined =>
  OFFERED[integration.id]?.keySite;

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

/** The environment variable the service found the key in, if any. */
export function envDetected(integration: IntegrationInfo): string | null {
  const env = integration.connections.find((c) => c.type === "env");
  return env?.type === "env" ? env.name : null;
}

/** Its stored key. */
export const accountOf = (integration: IntegrationInfo): Account | undefined =>
  integration.connections.find((c): c is Account => c.type === "credential");

/** One can sign in with a ChatGPT account and use its plan. */
export const CHATGPT = "chatgpt";
export const takesChatGpt = (integration: IntegrationInfo): boolean =>
  integration.methods.some((m) => m.type === "oauth" && m.id === CHATGPT);

/** One added by its address may work without a key. */
export function isConnected(integration: IntegrationInfo): boolean {
  return integration.connections.length > 0 || isCustom(integration);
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

/** Any other address with an API that we know. */
export const CUSTOM_NAME = "Compatible endpoint";

export const CUSTOM_APIS: readonly {
  value: CustomProvider["api"];
  label: string;
  example: string;
}[] = [
  {
    value: "chat-completions",
    label: "OpenAI Chat Completions",
    example: "http://localhost:11434/v1",
  },
  {
    value: "responses",
    label: "OpenAI Responses",
    example: "https://api.example.com/v1",
  },
  {
    value: "messages",
    label: "Anthropic Messages",
    example: "https://api.example.com/anthropic",
  },
  {
    value: "generate-content",
    label: "Google Gemini",
    example: "https://api.example.com/v1beta",
  },
];

export const NEW_CUSTOM: Omit<CustomProvider, "key"> = {
  name: "",
  api: "chat-completions",
  url: "",
  models: [],
};

/** As people type them: one per line, or with commas between. */
export const modelIdsOf = (typed: string): string[] =>
  typed.split(/[\s,]+/).filter((id) => id !== "");
