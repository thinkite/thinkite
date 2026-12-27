/**
 * End-to-end: the provider connection calls against a server of its own (see
 * `isolated-service.e2e.ts`), so its credentials never touch the user's. No
 * model turns. Gated by `THINKITE_E2E_PROVIDERS=1`:
 *
 *   THINKITE_E2E_PROVIDERS=1 bunx vp test run packages/oc-client/src/integrations.e2e.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { OcClient } from "./client.ts";
import {
  type IsolatedService,
  startIsolatedService,
} from "./isolated-service.e2e.ts";

const runIf =
  process.env.THINKITE_E2E_PROVIDERS === "1" ? describe : describe.skip;

runIf("provider connections (isolated service)", () => {
  let service: IsolatedService;
  let client: OcClient;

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

  it("connects a key, renames, switches and removes accounts", async () => {
    await client.connectKey("deepseek", "sk-e2e-first");
    const [first] = await credentials();
    expect(first).toMatchObject({ method: "key", label: "DeepSeek" });
    const providers = await client.listProviders();
    expect(providers.map((p) => p.id)).toContain("deepseek");

    await client.renameCredential(first?.id as string, "Work");
    await client.connectKey("deepseek", "sk-e2e-second");
    const two = await credentials();
    expect(two).toHaveLength(2);
    expect(two.map((c) => c.label)).toContain("Work");

    // The one in use comes first: the newest key, until told otherwise.
    expect(two[0]?.id).not.toBe(first?.id);
    await client.activateCredential(first?.id as string);
    expect((await credentials())[0]?.id).toBe(first?.id);

    for (const c of two) await client.removeCredential(c.id);
    expect(await credentials()).toEqual([]);
  });
});
