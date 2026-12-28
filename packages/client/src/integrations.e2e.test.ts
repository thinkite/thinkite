/**
 * End-to-end: the provider connection calls against a server of its own (see
 * `isolated-service.e2e.ts`), so its credentials never touch the user's. No
 * model turns. Gated by `THINKITE_E2E_PROVIDERS=1`:
 *
 *   THINKITE_E2E_PROVIDERS=1 bunx vp test run packages/client/src/integrations.e2e.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Client } from "./client.ts";
import {
  type IsolatedService,
  startIsolatedService,
} from "./isolated-service.e2e.ts";

const runIf =
  process.env.THINKITE_E2E_PROVIDERS === "1" ? describe : describe.skip;

runIf("provider connections (isolated service)", () => {
  let service: IsolatedService;
  let client: Client;

  beforeAll(async () => {
    service = await startIsolatedService("oc-providers-e2e-");
    client = service.client;
  }, 40_000);

  afterAll(() => service?.stop());

  const deepseek = async () =>
    (await client.listIntegrations()).find((i) => i.id === "deepseek");
  const credentials = async () =>
    (await deepseek())?.connections.flatMap((c) =>
      c.type === "credential" ? [c] : [],
    ) ?? [];

  it("lists providers with how each connects", async () => {
    const all = await client.listIntegrations();
    const openai = all.find((i) => i.id === "openai");
    expect(openai?.methods.map((m) => m.type)).toContain("key");
    expect((await deepseek())?.connections).toEqual([]);
  });

  it("connects a key, replaces it and removes it", async () => {
    await client.connectKey("deepseek", "sk-e2e-first");
    const [first] = await credentials();
    expect(first).toMatchObject({ method: "key", label: "DeepSeek" });
    const providers = await client.listProviders();
    expect(providers.map((p) => p.id)).toContain("deepseek");

    await client.connectKey("deepseek", "sk-e2e-second");
    const [second, ...others] = await credentials();
    expect(others).toEqual([]);
    expect(second?.id).not.toBe(first?.id);

    await client.removeCredential(second?.id as string);
    expect(await credentials()).toEqual([]);
  });
});
