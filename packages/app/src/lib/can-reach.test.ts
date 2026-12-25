import { PROTOCOL_VERSION } from "@thinkite/protocol";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { canReach, type ReachOptions } from "./can-reach";
import type { WireTransport } from "./wire-transport";

/** A computer that answers `hello` with `answer`, or not at all. */
function computer(answer: unknown) {
  let onFrame: ((frame: unknown) => void) | null = null;
  const close = vi.fn();
  const wire: WireTransport = {
    send: () => {
      if (answer !== undefined) queueMicrotask(() => onFrame?.(answer));
    },
    diagnostics: () => ({ kind: "iroh" }),
    setOnFrame: (cb) => {
      onFrame = cb;
    },
    setOnClose: () => {},
    close,
  };
  return { wire, close };
}

const options = (over: Partial<ReachOptions>) => ({
  credential: async () => "the-credential",
  dropCredential: vi.fn(),
  dial: async () => {
    throw new Error("no route");
  },
  checkNetwork: vi.fn(async () => {}),
  ...over,
});

const WELCOME = { type: "server_info", protocolVersion: PROTOCOL_VERSION };

afterEach(() => vi.useRealTimers());

describe("canReach", () => {
  it("hangs up once the computer has let it in", async () => {
    const { wire, close } = computer(WELCOME);
    const opts = options({ dial: async () => wire });
    expect(await canReach(opts)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(opts.checkNetwork).not.toHaveBeenCalled();
  });

  it("does not count a computer that refuses this account", async () => {
    const { wire, close } = computer({
      type: "error",
      code: "unauthenticated",
      message: "credential refused: wrong_owner",
      reason: "wrong_owner",
    });
    const opts = options({ dial: async () => wire });
    expect(await canReach(opts)).toBe(false);
    expect(opts.dropCredential).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("counts a computer on another version", async () => {
    const { wire } = computer({
      type: "error",
      code: "incompatible_protocol",
      message: "too old",
      protocolVersion: "0.1.0",
    });
    expect(await canReach(options({ dial: async () => wire }))).toBe(true);
  });

  it("gives up on a computer that does not answer", async () => {
    vi.useFakeTimers();
    const { wire, close } = computer(undefined);
    const result = canReach(options({ dial: async () => wire }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not blame the computer when the phone has no network", async () => {
    const offline = new Error("unreachable");
    const fail = async () => {
      throw offline;
    };
    await expect(canReach(options({ checkNetwork: fail }))).rejects.toBe(
      offline,
    );
    await expect(canReach(options({ credential: fail }))).rejects.toBe(offline);
    expect(await canReach(options({}))).toBe(false);
  });
});
