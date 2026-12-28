import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { expect, it, vi } from "vite-plus/test";
import { computerClient, Transport } from "./computer-client";
import type { ClientIdentity } from "./identity";

vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
/** A computer that answers everything as long as the wire is open. */
vi.mock("./iroh-wire", () => ({
  connectIrohWire: async () => {
    let onFrame: ((frame: object) => void) | null = null;
    let onClose = () => {};
    return {
      send: ({ requestId }: { requestId?: string }) =>
        queueMicrotask(() =>
          onFrame?.(
            requestId
              ? { requestId, home: "/home" }
              : { type: "server_info", protocolVersion: PROTOCOL_VERSION },
          ),
        ),
      setOnFrame: (cb: typeof onFrame) => (onFrame = cb),
      setOnClose: (cb: typeof onClose) => (onClose = cb),
      close: () => {
        onFrame = null;
        onClose();
      },
    };
  },
}));

const connect = () =>
  Transport.connect({} as ClientIdentity, "a computer", {
    get: async () => ({
      credential: "",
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
  computerClient._detachTransport();
  const next = await connect();
  computerClient._attachTransport(next);
  await expect(waiting).resolves.toMatchObject({ home: "/home" });
  next.close();
});
