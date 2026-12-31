import { t } from "@lingui/core/macro";
import {
  type CredentialRejectReason,
  isProtocolCompatible,
  outdatedSide,
  PROTOCOL_VERSION,
} from "@thinkite/protocol";

/**
 * Byte-layer seam between `Transport` (the RPC/frame layer in
 * computer-client.ts) and a concrete transport — today only
 * `iroh-wire.ts` (QUIC bi-stream, length-prefix framing), but the seam
 * stays: both sides of the interface deal in whole, parsed protocol
 * frames, so the RPC layer above is transport-blind and future wires
 * (e.g. a PTY side-channel) slot in underneath.
 */
/** One network path of a live iroh connection (direct IP or relay). */
export interface WirePathInfo {
  /** Opaque per-path id — the ONLY stable unique key. `remoteAddr` is
   *  NOT unique: a QUIC path is a (local interface ↔ remote addr)
   *  four-tuple, so after roaming the old and new paths share one
   *  remote addr and differ only on the local side, which the
   *  snapshot doesn't show. */
  id: string;
  /** `ip:port` for direct paths, relay URL for relay paths. */
  remoteAddr: string;
  /** True if QUIC currently sends application data over this path. */
  isSelected: boolean;
  kind: "ip" | "relay";
  rttMs: number;
}

/**
 * Point-in-time transport diagnostics for the measurement panel
 * (Settings → host). Samples live QUIC state (rtt, open paths) on
 * every call — poll to watch path migration during roaming tests.
 * Fields degrade to undefined once the connection is closed.
 */
export interface WireDiagnostics {
  kind: "iroh";
  rttMs?: number;
  paths?: WirePathInfo[];
}

export interface WireTransport {
  /** Send one protocol frame. May throw synchronously when the
   *  underlying channel refuses the write (caller decides whether that
   *  fails one request or the whole transport). */
  send(frame: unknown): void;
  /** Sample transport diagnostics. Cheap; safe after close (fields
   *  degrade to undefined). */
  diagnostics(): WireDiagnostics;
  /** Replace the inbound-frame listener. Frames arrive fully
   *  reassembled and JSON-parsed. Latest registration wins (the hello
   *  handshake registers first, then hands off to the frame router);
   *  null clears. */
  setOnFrame(cb: ((frame: unknown) => void) | null): void;
  /** Replace the transport-fatal listener (remote close, ICE/QUIC
   *  failure, network death). Fires at most once. Latest wins; null
   *  clears. */
  setOnClose(cb: (() => void) | null): void;
  /** Idempotent. Closing locally still fires the close listener —
   *  callers that initiated the close track that themselves (see
   *  Transport.intentionallyClosed). */
  close(): void;
}

/**
 * Wire-version mismatch between app and computer (each side's frames
 * carry its PROTOCOL_VERSION, so `outdatedSide` names the stale one).
 *
 * Unlike a transient unreachable-computer failure, this is TERMINAL: no
 * amount of retrying changes the version check. `ComputerClientProvider`
 * routes it to a terminal `error` state and stops the auto-reconnect
 * loop (the user re-attempts via `reset()` after updating).
 */
export class IncompatibleProtocolError extends Error {
  readonly appProtocolVersion = PROTOCOL_VERSION;
  readonly computerProtocolVersion: string | null;
  /** Which side is too old. `"computer"` → update the computer, `"app"` →
   *  update this app, `"unknown"` → no usable computer version, update both. */
  readonly outdatedSide: "app" | "computer" | "unknown";
  constructor(computerProtocolVersion: string | null = null) {
    const side =
      computerProtocolVersion === null
        ? null
        : outdatedSide(computerProtocolVersion);
    super(
      side === "remote"
        ? t`Thinkite on your computer is out of date. Update it there, then try again.`
        : side === "local"
          ? t`This app is out of date. Update Thinkite from the App Store, then try again.`
          : t`Thinkite is out of date. Update it on this phone and on your computer, then try again.`,
    );
    this.name = "IncompatibleProtocolError";
    this.computerProtocolVersion = computerProtocolVersion;
    this.outdatedSide =
      side === "remote" ? "computer" : side === "local" ? "app" : "unknown";
  }
}

/** The computer refused the credential. Not terminal: the next attempt
 *  brings a new one, and what stands in the way (another account signed in
 *  there, a clock that is off) can clear on the computer. */
export class CredentialRefusedError extends Error {
  readonly reason: CredentialRejectReason | null;
  constructor(reason: CredentialRejectReason | null) {
    super(t`credential refused: ${reason ?? "no reason given"}`);
    this.name = "CredentialRefusedError";
    this.reason = reason;
  }
}

/**
 * The opening handshake, shared by every transport: send `hello` with the
 * connect credential, resolve on a compatible `server_info`, reject on the
 * computer's `incompatible_protocol` error (or an incompatible server_info —
 * defense in depth against asymmetric compat-rule drift), a refused
 * credential, transport close, or the deadline.
 *
 * Uses the wire's frame/close listener slots and clears them on
 * settle — the caller installs its own runtime listeners afterwards.
 */
export function helloHandshake(
  wire: WireTransport,
  credential: string,
  deadlineAt: number,
  timeoutMessage: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      wire.setOnFrame(null);
      wire.setOnClose(null);
      fn();
    };
    const timeoutId = setTimeout(
      () => finish(() => reject(new Error(timeoutMessage))),
      Math.max(0, deadlineAt - Date.now()),
    );
    wire.setOnClose(() =>
      finish(() =>
        reject(new Error("connection closed during version handshake")),
      ),
    );
    wire.setOnFrame((raw) => {
      const frame = raw as {
        type?: string;
        code?: string;
        message?: string;
        protocolVersion?: string;
        reason?: CredentialRejectReason;
      };
      if (frame.type === "error" && frame.code === "unauthenticated") {
        finish(() => reject(new CredentialRefusedError(frame.reason ?? null)));
        return;
      }
      if (frame.type === "error" && frame.code === "incompatible_protocol") {
        // Keep the computer's diagnostic text (which version it wanted,
        // which we sent) in a console.warn for debugging; user-facing
        // copy comes from IncompatibleProtocolError.
        if (frame.message) {
          console.warn(
            `computer reported incompatible_protocol: ${frame.message}`,
          );
        }
        finish(() =>
          reject(new IncompatibleProtocolError(frame.protocolVersion ?? null)),
        );
        return;
      }
      if (
        frame.type === "server_info" &&
        typeof frame.protocolVersion === "string"
      ) {
        const version = frame.protocolVersion;
        if (!isProtocolCompatible(version)) {
          finish(() => reject(new IncompatibleProtocolError(version)));
          return;
        }
        finish(resolve);
      }
      // Anything else pre-handshake is unexpected — wait for the
      // deadline rather than guess at it.
    });
    try {
      wire.send({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        credential,
      });
    } catch (err) {
      finish(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
}
