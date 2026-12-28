import type { IntegrationInfo } from "@thinkite/client";
import { describe, expect, it } from "vite-plus/test";
import {
  accountOf,
  addableOf,
  connectedOf,
  customId,
  envDetected,
  keySiteOf,
  nameOf,
} from "./providers";

const integration = (
  id: string,
  name: string,
  extra: Partial<IntegrationInfo> = {},
): IntegrationInfo => ({
  id,
  name,
  methods: [{ type: "key" }, { type: "env", names: [] }],
  connections: [],
  ...extra,
});

const key = (id: string, label: string) =>
  ({ type: "credential", id, label, method: "key" }) as const;

describe("providers model", () => {
  it("knows when the key comes from the environment", () => {
    const openai = integration("openai", "OpenAI", {
      methods: [{ type: "key" }, { type: "env", names: ["OPENAI_API_KEY"] }],
      connections: [{ type: "env", name: "OPENAI_API_KEY" }],
    });
    expect(envDetected(openai)).toBe("OPENAI_API_KEY");
    expect(envDetected(integration("x", "X"))).toBeNull();
  });

  it("lists every configured provider, Go first, and offers a chosen few", () => {
    const all = [
      integration("zai", "Z.AI"),
      integration("302ai", "302.AI"),
      integration("groq", "Groq", { connections: [key("cred_q", "Groq")] }),
      integration("anthropic", "Anthropic"),
      integration("deepseek", "DeepSeek", {
        connections: [key("cred_d", "DeepSeek")],
      }),
      integration("opencode-go", "OpenCode Go", {
        connections: [key("cred_g", "Go")],
      }),
    ];
    expect(connectedOf(all).map((i) => i.id)).toEqual([
      "opencode-go",
      "deepseek",
      "groq",
    ]);
    // Neither what is connected nor what Thinkite does not offer.
    expect(addableOf(all).map((i) => i.id)).toEqual(["anthropic", "zai"]);
  });

  it("calls an offered provider by its common name, and says where its key is from", () => {
    const kimi = integration("moonshotai", "Moonshot AI");
    expect(nameOf(kimi)).toBe("Kimi");
    const groq = integration("groq", "Groq");
    expect(nameOf(groq)).toBe("Groq");
    expect(keySiteOf(kimi)).toBe("platform.kimi.ai");
    expect(keySiteOf(groq)).toBeUndefined();
  });

  it("tells a stored key from one in a variable", () => {
    const env = { type: "env" as const, name: "OPENAI_API_KEY" };
    const of = (connections: IntegrationInfo["connections"]) =>
      accountOf(integration("openai", "OpenAI", { connections }));
    expect(of([key("cred_work", "Work"), env])?.id).toBe("cred_work");
    expect(of([env])).toBeUndefined();
  });

  it("treats a provider added by its address as connected without a key", () => {
    const relay = integration("custom-relay", "Relay");
    expect(connectedOf([integration("openai", "OpenAI"), relay])).toEqual([
      relay,
    ]);
  });

  it("finds a free ID for an address of one's own", () => {
    expect(customId("My Relay!", [])).toBe("custom-my-relay");
    expect(customId("My Relay", ["custom-my-relay"])).toBe("custom-my-relay-2");
    expect(customId("中转站", ["custom-provider"])).toBe("custom-provider-2");
  });
});
