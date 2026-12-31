import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { Computer } from "@thinkite/protocol";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";
import { account, useAccount } from "./account-instance";
import {
  type ComputerClient,
  computerClient,
  IncompatibleProtocolError,
  Transport,
} from "./computer-client";
import { loadOrCreateIdentity } from "./identity";

// Reconnect tuning — paseo's defaults (`packages/server/src/client/daemon-client.ts`).
// Curve: 1.5s, 3s, 6s, 12s, 24s, 30s, 30s, ... (capped). No max attempts —
// retry forever; the user can go to another computer if it never recovers.
const RECONNECT_BASE_DELAY_MS = 1500;
const RECONNECT_MAX_DELAY_MS = 30_000;
const reconnectDelayMs = (attempt: number): number =>
  Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS);

// Stable facade — the module-level singleton (see computer-client.ts). One
// instance for the whole app process, kept alive across every transport
// reconnect. The Transport comes and goes (one per successful connect); the
// Provider swaps it via _attachTransport / _detachTransport without changing
// the facade identity. Consumers bind to this object and never see a null /
// re-identified `client`. Held at module scope (not a useRef) so code outside
// of React can import it directly.
const facade = computerClient;

/**
 * Internal state machine. Wider than what most consumers see — derive a
 * 4-tone `connectionStatus` for UI in `useComputerClient` below.
 *
 * `connecting.attempt` and `offline.attempt` track the position in the
 * exponential-backoff sequence. `attempt === 0` means "first try since
 * launch / reset / going to this computer". On a successful connect the
 * counter resets so that a brief drop heals quickly with a 1.5s retry, not
 * a 30s one.
 *
 * Axis note: this is the connection-HEALTH machine. WHICH computer the app
 * is on is the account's to say (`selected` in account.ts), and is what the
 * route gate reads. Do NOT route off health: a dropped connection must not
 * move the user off the main UI.
 */
type ComputerState =
  | { status: "connecting"; attempt: number }
  | { status: "ready" }
  | { status: "offline"; reason?: string; attempt: number }
  | { status: "error"; error: Error };

/** A computer drops a device it has not heard from for this long. */
const DROPPED_AFTER_MS = 30_000;

const FIRST_TRY: ComputerState = { status: "connecting", attempt: 0 };
const NOT_CONNECTED = { publicKey: null, state: FIRST_TRY };

/**
 * Public 4-tone status for UI badges. `null` when the app is on no computer
 * — there's nothing to show.
 *
 *   online      → success (green)
 *   connecting  → actively trying
 *   offline     → waiting for next backoff slot
 *   error       → destructive (red) — terminal handshake failure
 */
export type ConnectionStatus = "connecting" | "online" | "offline" | "error";

function deriveConnectionStatus(state: ComputerState): ConnectionStatus {
  switch (state.status) {
    case "connecting":
      return "connecting";
    case "ready":
      return "online";
    case "offline":
      return "offline";
    case "error":
      return "error";
  }
}

/**
 * iOS systemColor hex for the status dot. UX choice (vs paseo's 4-tone):
 * we collapse `connecting` and `offline` to the same gray since the
 * brief amber flicker between an offline drop and the next handshake is
 * too short to be useful (~200ms in happy path), and a clear binary
 * "online vs not" is easier for users to scan. Internal state machine
 * still distinguishes the two for retry timing.
 */
export function statusColor(status: ConnectionStatus | null): string {
  switch (status) {
    case "online":
      return "#34C759"; // systemGreen
    case "connecting":
    case "offline":
      return "#8E8E93"; // systemGray — not online, retry loop owns the recovery
    case "error":
      return "#FF3B30"; // systemRed — terminal handshake failure
    case null:
      return "#8E8E93";
  }
}

/** Human-readable label paired with `statusColor`. */
export function statusLabel(
  status: ConnectionStatus | null,
): MessageDescriptor {
  switch (status) {
    case "online":
      return msg`Online`;
    case "connecting":
    case "offline":
      return msg`Offline`;
    case "error":
      return msg`Error`;
    case null:
      return { id: "—" };
  }
}

interface ComputerClientContextValue {
  /** Stable facade reference — same instance for the Provider's
   *  lifetime. Use this for all RPCs; the underlying Transport gets
   *  swapped on each reconnect transparently. */
  client: ComputerClient;
  /**
   * The computer the app is on, whether or not it can be reached: UI keeps
   * its name through `offline` and the reconnect loop. Null when signed out
   * or none is chosen, and then the route gate shows the screens for that.
   */
  computer: Computer | null;
  /** True during any in-flight handshake (the first, and every reconnect). */
  isLoading: boolean;
  /** Sticky: true once there is something to show — no computer to connect
   *  to, or a first connection attempt that ended either way. Use this for
   *  one-shot UX like the splash gate. */
  isInitialized: boolean;
  error: Error | null;
  /** The protocol mismatch that blocks this computer, else null. Sticky
   *  through retries, unlike `error`; the update-required route gate keys
   *  off it, and its `outdatedSide` picks that screen's copy + action. */
  protocolError: IncompatibleProtocolError | null;
  /** 4-tone status for UI badges; null when on no computer. */
  connectionStatus: ConnectionStatus | null;
  /** Tear down the current connection (if any) and connect again. */
  reset: () => void;
}

const Ctx = createContext<ComputerClientContextValue | null>(null);

/**
 * Owns the app's single live computer connection: to the computer the
 * account has selected, following it from one to the next.
 *
 * Auto-reconnect: every connection failure — the first handshake included —
 * schedules an exponential-backoff retry and leaves the selection alone. A
 * failure is overwhelmingly a transient unreachable computer (Mac asleep,
 * Thinkite not running or signed out there, network blip). The selection
 * only changes when the user picks another computer, signs out, or the
 * computer leaves the account's list.
 *
 * Wrap any tree that calls `useComputerClient()` (typically inside
 * `<QueryClientProvider>` at the layout root).
 */
export function ComputerClientProvider({ children }: { children: ReactNode }) {
  const accountReady = useAccount((s) => s.ready);
  const computer = useAccount((s) => s.selected);
  const publicKey = computer?.publicKey ?? null;

  // Both records name the computer they are about. After a switch they
  // still hold the last one's until the new connection reports, and must
  // not be read as this one's.
  const [connection, setConnection] = useState<{
    publicKey: string | null;
    state: ComputerState;
  }>(NOT_CONNECTED);
  // Set when a handshake fails with IncompatibleProtocolError; cleared ONLY
  // on a successful handshake. Deliberately NOT derived from the state — a
  // retry flips that to `connecting` (error gone) and the update-required
  // route guard would flicker back to the main UI mid-retry.
  const [mismatch, setMismatch] = useState<{
    publicKey: string;
    error: IncompatibleProtocolError;
  } | null>(null);
  // Sticky: flips to true on the first settled attempt, never flips back.
  // Splash UX keys off this — `isLoading` flickers on every reconnect and
  // would otherwise re-mount the splash branch.
  const [settled, setSettled] = useState(false);

  // Bumped on every (re)connect and teardown. In-flight async work detects
  // supersession by comparing its captured epoch to the current value;
  // mismatch = bail out without touching state.
  const epochRef = useRef(0);
  const transportRef = useRef<Transport | null>(null);
  // Pending reconnect schedule. Cleared on every teardown.
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Drop the connection and whatever was about to replace it. */
  const teardown = useCallback(() => {
    epochRef.current += 1;
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    // Detach BEFORE closing — facade re-arms its readyPromise so any
    // in-flight RPC blocks until the next attach instead of resolving
    // against a dead transport. Then close the old transport.
    const transport = transportRef.current;
    transportRef.current = null;
    if (transport !== null) facade._detachTransport();
    transport?.close();
  }, []);

  // `connect` hands timers and the transport's close handler a way back to
  // `reconnect`. A hook dependency would be a cycle, so they reach it
  // through this ref, which the effect after `reconnect` keeps current.
  const reconnectRef = useRef<(key: string, attempt: number) => void>(() => {});

  const connect = useCallback(
    (key: string, attempt: number) => {
      teardown();
      const epoch = epochRef.current;
      const settle = (state: ComputerState) => {
        setConnection({ publicKey: key, state });
        setSettled(true);
      };
      const retryIn = (delay: number, nextAttempt: number) => {
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null;
          if (epoch === epochRef.current)
            reconnectRef.current(key, nextAttempt);
        }, delay);
      };

      void (async () => {
        let transport: Transport;
        try {
          const identity = await loadOrCreateIdentity();
          transport = await Transport.connect(identity, key, {
            get: (options) =>
              account.credential(key, identity.publicKeyB64, options),
            drop: () => account.dropCredential(key),
          });
        } catch (err) {
          if (epoch !== epochRef.current) return;
          // Protocol mismatch is TERMINAL — retrying can't change a version
          // check. Stop the auto-reconnect loop; the user re-attempts via
          // reset() after updating.
          if (err instanceof IncompatibleProtocolError) {
            setMismatch({ publicKey: key, error: err });
            settle({ status: "error", error: err });
            return;
          }
          const reason = err instanceof Error ? err.message : String(err);
          const delay = reconnectDelayMs(attempt);
          console.log(
            `[transport] connect attempt=${attempt} failed (${reason}) — retry in ${delay}ms ${new Date().toISOString()}`,
          );
          settle({ status: "offline", reason, attempt });
          retryIn(delay, attempt + 1);
          return;
        }
        if (epoch !== epochRef.current) {
          transport.close();
          return;
        }
        const d = transport.transportDiagnostics();
        console.log(
          `[transport] ready kind=${d.kind} wire=${d.wireMs}ms hello=${d.helloMs}ms attempt=${attempt} ${new Date().toISOString()}`,
        );
        transport.setOnUnexpectedClose(() => {
          if (epoch !== epochRef.current) return;
          // Timestamp of loss DETECTION, however the wire noticed.
          console.log(`[transport] lost ${new Date().toISOString()}`);
          facade._detachTransport();
          setConnection({
            publicKey: key,
            state: { status: "offline", attempt: 0 },
          });
          retryIn(reconnectDelayMs(0), 1);
        });
        transportRef.current = transport;
        // Attach to the stable facade — readyPromise resolves.
        facade._attachTransport(transport);
        setMismatch(null);
        settle({ status: "ready" });
      })();
    },
    [teardown],
  );
  // Every connect but a computer's first shows `connecting` with its
  // attempt; the first is read that way already (see `state` below).
  const reconnect = useCallback(
    (key: string, attempt: number) => {
      setConnection({
        publicKey: key,
        state: { status: "connecting", attempt },
      });
      connect(key, attempt);
    },
    [connect],
  );
  useEffect(() => {
    reconnectRef.current = reconnect;
  }, [reconnect]);

  useEffect(() => {
    if (publicKey === null) return;
    connect(publicKey, 0);
    return () => {
      teardown();
      // Coming back to the same computer starts over, too.
      setConnection(NOT_CONNECTED);
    };
  }, [publicKey, connect, teardown]);

  const reset = useCallback(() => {
    if (publicKey !== null) reconnect(publicKey, 0);
  }, [publicKey, reconnect]);

  // Back after so long that the computer has dropped this device: connect
  // again now, rather than when the heartbeat finds out.
  useEffect(() => {
    let leftAt: number | null = null;
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") leftAt = Date.now();
      if (next !== "active" || leftAt === null) return;
      const away = Date.now() - leftAt;
      leftAt = null;
      if (away >= DROPPED_AFTER_MS) reset();
    });
    return () => sub.remove();
  }, [reset]);

  const state =
    connection.publicKey === publicKey ? connection.state : FIRST_TRY;
  const value = useMemo<ComputerClientContextValue>(
    () => ({
      client: facade,
      computer,
      isLoading: computer !== null && state.status === "connecting",
      isInitialized: accountReady && (computer === null || settled),
      error: state.status === "error" ? state.error : null,
      protocolError:
        mismatch !== null && mismatch.publicKey === computer?.publicKey
          ? mismatch.error
          : null,
      connectionStatus:
        computer === null ? null : deriveConnectionStatus(state),
      reset,
    }),
    [accountReady, computer, state, mismatch, settled, reset],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useComputerClient(): ComputerClientContextValue {
  const v = useContext(Ctx);
  if (!v) {
    throw new Error(
      "useComputerClient must be used inside <ComputerClientProvider>",
    );
  }
  return v;
}
