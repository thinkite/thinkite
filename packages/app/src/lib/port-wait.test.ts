import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { ForwardState } from "./port-forward";
import { settlePort } from "./port-wait";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function makeSource(ask: () => Promise<void>) {
  let state: ForwardState = {
    ports: [],
    listening: new Set(),
    failed: new Map(),
  };
  const listeners = new Set<() => void>();
  return {
    now: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    ask: vi.fn(ask),
    listeners,
    set(next: Partial<ForwardState>) {
      state = { ...state, ...next };
      for (const l of listeners) l();
    },
  };
}

describe("settlePort", () => {
  it("does not ask about a port it listens on", async () => {
    const source = makeSource(async () => {});
    source.set({ listening: new Set([8000]) });
    expect(await settlePort(8000, source)).toBe(true);
    expect(source.ask).not.toHaveBeenCalled();
  });

  it("believes the computer when it knows no such server", async () => {
    const source = makeSource(async () => {});
    expect(await settlePort(8000, source)).toBe(true);
    expect(source.now().listening.has(8000)).toBe(false);
  });

  it("waits for a connection that comes back", async () => {
    const source = makeSource(() => Promise.reject(new Error("closed")));
    const settled = settlePort(8000, source);
    await vi.advanceTimersByTimeAsync(3000);
    source.set({ listening: new Set([3000]) });
    source.set({ listening: new Set([3000, 8000]) });
    expect(await settled).toBe(true);
    expect(source.listeners.size).toBe(0);
  });

  it("gives up, and says that it does not know", async () => {
    const source = makeSource(() => new Promise(() => {}));
    const settled = settlePort(8000, source);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await settled).toBe(false);
    expect(source.listeners.size).toBe(0);
  });
});
