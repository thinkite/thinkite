import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { expect, it, vi } from "vite-plus/test";
import { computerClient, Transport } from "./computer-client";
import type { ClientIdentity } from "./identity";
import type { WireTransport } from "./wire-transport";

vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("./iroh-wire", () => ({ connectIrohWire: async () => makeWire() }));

/** A computer that answers everything as long as the wire is open. */
function makeWire(): WireTransport {
  let onFrame: ((frame: unknown) => void) | null = null;
  let onClose: (() => void) | null = null;
  return {
    send(frame) {
      const { type, requestId } = frame as { type: string; requestId?: string };
      const answer =
        type === "hello"
          ? { type: "server_info", protocolVersion: PROTOCOL_VERSION }
          : { type, requestId, home: "/home", recentCwds: [] };
      queueMicrotask(() => onFrame?.(answer));
    },
    diagnostics: () => ({ kind: "iroh" }),
    setOnFrame: (cb) => {
      onFrame = cb;
    },
    setOnClose: (cb) => {
      onClose = cb;
    },
    close: () => {
      onFrame = null;
      onClose?.();
    },
  };
}

const connect = () =>
  Transport.connect({} as ClientIdentity, "a computer", {
    get: async () => ({
      credential: "the-credential",
      receivedAt: Date.now(),
      lifetimeMs: 600_000,
    }),
    drop: () => {},
  });

it("fails what was asked as the connection closed, and answers from the next", async () => {
  const first = await connect();
  computerClient._attachTransport(first);
  const asked = computerClient.getFilesystemRoots();
  computerClient._detachTransport();
  first.close();
  await expect(asked).rejects.toThrow("closed");

  const waiting = computerClient.getFilesystemRoots();
  // Lost first, and then let go of for the next.
  computerClient._detachTransport();
  const next = await connect();
  computerClient._attachTransport(next);
  await expect(waiting).resolves.toMatchObject({ home: "/home" });
  next.close();
});
