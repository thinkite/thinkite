import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { describe, expect, it } from "vite-plus/test";
import {
  CredentialRefusedError,
  helloHandshake,
  IncompatibleProtocolError,
  type WireTransport,
} from "./wire-transport";

function fakeWire(answer: unknown) {
  let onFrame: ((frame: unknown) => void) | null = null;
  const sent: unknown[] = [];
  const wire: WireTransport = {
    send(frame) {
      sent.push(frame);
      queueMicrotask(() => onFrame?.(answer));
    },
    diagnostics: () => ({ kind: "iroh" }),
    setOnFrame: (cb) => {
      onFrame = cb;
    },
    setOnClose: () => {},
    close: () => {},
  };
  return { wire, sent };
}

const hello = (wire: WireTransport) =>
  helloHandshake(wire, "the-credential", Date.now() + 1000, "timed out");

describe("helloHandshake", () => {
  it("presents the credential", async () => {
    const { wire, sent } = fakeWire({
      type: "server_info",
      protocolVersion: PROTOCOL_VERSION,
    });
    await hello(wire);
    expect(sent).toEqual([
      {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        credential: "the-credential",
      },
    ]);
  });

  it("tells a refused credential from a version mismatch", async () => {
    const refused = fakeWire({
      type: "error",
      code: "unauthenticated",
      message: "credential refused: wrong_owner",
      reason: "wrong_owner",
    });
    const error = await hello(refused.wire).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CredentialRefusedError);
    expect(error).toMatchObject({ reason: "wrong_owner" });

    const old = fakeWire({
      type: "error",
      code: "incompatible_protocol",
      message: "",
      protocolVersion: "0.4.0",
    });
    await expect(hello(old.wire)).rejects.toBeInstanceOf(
      IncompatibleProtocolError,
    );
  });
});
