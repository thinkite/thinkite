/**
 * Gated live E2E against a server of its own (see `isolated-service.e2e.ts`):
 *
 *   THINKITE_E2E_OPENCODE=1 MODEL=provider/id bunx vp test run packages/oc-client/src/opencode.e2e.test.ts
 *
 * Creates a session, sends one prompt through the store, waits for the turn
 * to end, asserts the transcript settled onto the projection, and deletes
 * the session. The key of the provider comes from its environment variable.
 */

import { describe, expect, it } from "vite-plus/test";
import { startIsolatedService } from "./isolated-service.e2e.ts";
import { parseModelRef } from "./model-ref.ts";
import { createOcStore } from "./store/store.ts";

const enabled = process.env.THINKITE_E2E_OPENCODE === "1";

describe.skipIf(!enabled)("a live server", () => {
  it("creates, prompts, settles and deletes a session", async () => {
    const service = await startIsolatedService("oc-live-e2e-");
    const { client, dir } = service;
    const store = createOcStore({ client });
    try {
      await store.start();
      const session = await store.createSession({
        directory: dir,
        model: parseModelRef(process.env.MODEL ?? ""),
      });
      expect(store.rootSessions.get().map((s) => s.id)).toContain(session.id);

      await store.prompt(session.id, "Reply with exactly: pong");
      const rows = () => store.session.message.get()[session.id] ?? [];
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const last = rows().at(-1);
        if (!store.running.get().has(session.id) && last?.type === "idle")
          break;
        await new Promise((r) => setTimeout(r, 250));
      }
      store.flush();

      // Settled: the tail read after execution.succeeded merged the server rows.
      expect(rows().map((r) => r.type)).toEqual(["user", "assistant", "idle"]);
      const assistant = rows()[1];
      expect(assistant?.type === "assistant" ? assistant.finish : null).toBe(
        "stop",
      );
      expect(
        assistant?.type === "assistant"
          ? assistant.content.find((c) => c.type === "text")?.text.trim()
          : null,
      ).toBe("pong");
      const projection = await client.listMessages(session.id, { limit: 10 });
      expect(rows()).toMatchObject(projection.messages.slice().reverse());

      await client.deleteSession(session.id);
      const gone = Date.now() + 5000;
      while (
        Date.now() < gone &&
        store.session.info.get()[session.id] !== undefined
      ) {
        await new Promise((r) => setTimeout(r, 100));
        store.flush();
      }
      expect(store.session.info.get()[session.id]).toBeUndefined();
    } finally {
      store.stop();
      service.stop();
    }
  }, 150_000);
});
