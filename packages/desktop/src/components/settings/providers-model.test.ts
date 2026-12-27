import type { IntegrationInfo } from "@thinkite/oc-client";
import { describe, expect, it } from "vite-plus/test";
import {
  accountsOf,
  addableOf,
  connectedOf,
  customId,
  envDetected,
  keysPage,
  externalMethod,
  keyMethod,
  loginProblem,
  nameOf,
  sourceLabel,
} from "./providers-model";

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
  it("takes the provider's own key method, or a plain key", () => {
    const snowflake = integration("snowflake-cortex", "Snowflake", {
      methods: [
        {
          type: "key",
          label: "Paste PAT or bearer token",
          form: [{ key: "account", type: "string", title: "Account" }],
        },
        { type: "env", names: ["SNOWFLAKE_CORTEX_TOKEN"] },
      ],
    });
    expect(keyMethod(snowflake).label).toBe("Paste PAT or bearer token");
    const envOnly = integration("copilot", "Copilot", {
      methods: [{ type: "env", names: ["GITHUB_TOKEN"] }],
    });
    expect(keyMethod(envOnly)).toEqual({ type: "key" });
  });

  it("treats a provider with only an external login as keyless", () => {
    const login = {
      id: "claude-login",
      type: "external",
      label: "Claude Code login (claude auth login)",
    } as const;
    const claude = integration("claude-agent", "Claude Agent", {
      methods: [login],
    });
    expect(externalMethod(claude)).toEqual(login);
    expect(externalMethod(integration("openai", "OpenAI"))).toBeNull();
    expect(
      externalMethod(
        integration("both", "Both", { methods: [{ type: "key" }, login] }),
      ),
    ).toBeNull();
  });

  it("reads the problem off the active login", () => {
    const signedOut = {
      type: "credential",
      id: "cred_c",
      label: "Claude",
      method: "external",
      status: {
        status: "needs_auth",
        message: "Claude Code is not logged in.",
      },
    } as const;
    const claude = integration("claude-agent", "Claude Agent", {
      connections: [signedOut],
    });
    expect(loginProblem(claude)).toBe("Claude Code is not logged in.");
    expect(sourceLabel(claude)).toBe("External");
    expect(loginProblem(integration("x", "X"))).toBeNull();
  });

  it("knows when the key comes from the environment", () => {
    const openai = integration("openai", "OpenAI", {
      methods: [{ type: "key" }, { type: "env", names: ["OPENAI_API_KEY"] }],
      connections: [{ type: "env", name: "OPENAI_API_KEY" }],
    });
    expect(envDetected(openai)).toBe("OPENAI_API_KEY");
    expect(sourceLabel(openai)).toBe("Environment");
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

  it("calls an offered provider by its common name and knows its key page", () => {
    const kimi = integration("moonshotai", "Moonshot AI");
    expect(nameOf(kimi)).toBe("Kimi");
    expect(keysPage(kimi)).toContain("platform.kimi.ai");
    const groq = integration("groq", "Groq");
    expect(nameOf(groq)).toBe("Groq");
    expect(keysPage(groq)).toBeNull();
  });

  it("names how a provider is connected and keeps the active account first", () => {
    const accounts = [
      key("cred_work", "Work"),
      { ...key("cred_home", "Home"), method: "oauth" as const },
    ];
    const openai = integration("openai", "OpenAI", { connections: accounts });
    expect(sourceLabel(openai)).toBe("API key");
    expect(accountsOf(openai).map((a) => a.label)).toEqual(["Work", "Home"]);
    expect(
      sourceLabel(
        integration("o", "O", { connections: [accounts[1] as never] }),
      ),
    ).toBe("Signed in");
  });

  it("treats a provider added by its address as connected without a key", () => {
    const relay = integration("custom-relay", "Relay");
    expect(connectedOf([integration("openai", "OpenAI"), relay])).toEqual([
      relay,
    ]);
    expect(sourceLabel(relay)).toBe("Custom");
  });

  it("finds a free ID for an address of one's own", () => {
    expect(customId("My Relay!", [])).toBe("custom-my-relay");
    expect(customId("My Relay", ["custom-my-relay"])).toBe("custom-my-relay-2");
    expect(customId("中转站", ["custom-provider"])).toBe("custom-provider-2");
  });
});
