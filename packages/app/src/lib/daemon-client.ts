import type {
  DirectoryEntry,
  ForwardPort,
  PreviewEntry,
} from "@thinkite/protocol";
import * as Crypto from "expo-crypto";
import type { HeldCredential } from "./account";
import type { ClientIdentity } from "./identity";
import { connectIrohWire } from "./iroh-wire";
import {
  CredentialRefusedError,
  helloHandshake,
  type WireDiagnostics,
  type WireTransport,
} from "./wire-transport";

/** Wire diagnostics + connect timings, as served by the facade. */
export interface TransportDiagnostics extends WireDiagnostics {
  /** Wire establishment (QUIC dial incl. discovery + path upgrade). */
  wireMs: number;
  /** hello → server_info round trip on the established wire. */
  helloMs: number;
}

// Re-exported so consumers (daemon-client-context) keep their import
// path; the class itself moved to wire-transport.ts with the handshake
// that throws it.
export {
  CredentialRefusedError,
  IncompatibleProtocolError,
} from "./wire-transport";

/** Where a transport gets the credentials for its computer. */
export interface CredentialSource {
  /** `fresh`: a new one, not one held from before. */
  get(options?: { fresh?: boolean }): Promise<HeldCredential>;
  /** The computer refused the one it was given. */
  drop(): void;
}

interface PendingRequest {
  resolve: (frame: unknown) => void;
  reject: (err: Error) => void;
}

type GitStatusCallback = () => void;

/**
 * Max time we wait from "start connecting" to the hello handshake
 * settling. Covers: endpoint bind (first connect only) + relay/pkarr
 * discovery + QUIC dial + direct-path upgrade + hello→server_info.
 * Measured: ~400ms Wi-Fi cold, ~600ms cellular cold, ~20ms hot
 * reconnect; the slack is for hostile networks (relay-only paths).
 *
 * Also bounds the boot "Connecting…" screen before it falls to
 * `offline`; the retry loop covers overflow.
 */
const CONNECT_TIMEOUT_MS = 10_000;

const CONNECT_TIMEOUT_MESSAGE = "the computer did not answer in time";

/**
 * When to replace the credential in use, as a share of its lifetime (ten
 * minutes): early enough to ride out a few minutes without the service.
 */
const RENEW_AT = 0.6;
const RENEW_RETRY_MS = 30_000;

/**
 * Application-layer liveness probe. A peer that dies without a close
 * frame (kill -9, power loss, cable pull) is otherwise only detected by
 * the transport's own idle machinery — measured at ~35s on iroh (QUIC
 * default idle timeout, no FFI knob to tune it). A ping every 10s with
 * a 5s pong deadline bounds silent-death detection at ~15s worst case
 * (10.5s measured), and as a side effect keeps QUIC idle timers + NAT
 * mappings warm. Daemon side has answered `ping` with `pong` since the
 * WebRTC era — no daemon change.
 */
const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;

/**
 * Single underlying wire + RPC transport for the daemon connection.
 * Throwaway: one instance per successful connect; replaced wholesale on
 * every reconnect. Consumers should NEVER reference this directly —
 * they bind to the stable `DaemonClient` facade below, which holds a
 * `Transport | null` ref and swaps it out across reconnects.
 *
 * Renamed from the old public `DaemonClient` class on the facade
 * refactor (see project_v0_webrtc_pivot.md + the durable-streams /
 * Centrifuge inspiration). The static `connect` factory stays here —
 * Provider wires `Transport.connect(...)` → facade._attach.
 */
export class Transport {
  /**
   * Per-cwd git change callbacks. Set on `subscribeGitStatus`, cleared on
   * unsubscribe (only if the stored cb is still the same identity), and
   * cleared en masse on transport close. Keyed by `cwd` — git watcher
   * state is per-workspace on the daemon.
   */
  private readonly gitStatusCallbacks = new Map<string, GitStatusCallback>();
  /** The forward-port subscriber, if any (one per connection). */
  private forwardPortsCallback: ((ports: ForwardPort[]) => void) | null = null;
  /** Per-directory server-list subscribers, like `gitStatusCallbacks`. */
  private readonly previewsCallbacks = new Map<
    string,
    (entries: PreviewEntry[]) => void
  >();
  /**
   * `true` once `close()` has been called by the consumer — distinguishes
   * "user / context tore down the connection" from "transport dropped on
   * its own". Drives whether onUnexpectedClose fires.
   */
  private intentionallyClosed = false;
  /** The wire is gone, whoever closed it. */
  private closed = false;

  /** Liveness probe timers (see PING_INTERVAL_MS). Started by
   *  `installMessageHandlers`, cleared on close/teardown. */
  private pingIntervalId: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private renewTimeoutId: ReturnType<typeof setTimeout> | null = null;

  /**
   * Optional callback invoked when the transport closes WITHOUT a prior
   * `close()` call. Set by the context provider after a successful connect
   * to wire up auto-reconnect.
   */
  private onUnexpectedClose: (() => void) | null = null;

  private constructor(
    private readonly wire: WireTransport,
    private readonly pending: Map<string, PendingRequest>,
    /** Connect-time measurements (phase-4 panel): wire establishment
     *  and hello handshake durations. */
    private readonly timings: { wireMs: number; helloMs: number },
    private readonly credentials: CredentialSource,
  ) {}

  /** Live wire diagnostics + connect timings for the Settings panel. */
  transportDiagnostics(): TransportDiagnostics {
    return {
      ...this.wire.diagnostics(),
      wireMs: this.timings.wireMs,
      helloMs: this.timings.helloMs,
    };
  }

  /**
   * Register a one-shot handler invoked when the underlying transport
   * drops without an explicit `close()` from the consumer (network blip,
   * daemon crash, ICE timeout, etc.). Call before any await yields after
   * connect resolves so the handler is wired before any close can fire.
   */
  setOnUnexpectedClose(cb: (() => void) | null): void {
    this.onUnexpectedClose = cb;
  }

  /**
   * Connect to a computer: dial it over iroh, then say `hello` with a
   * connect credential from the account service. The two are fetched and
   * dialled at once, so the credential costs no extra wait.
   *
   * One deadline (`CONNECT_TIMEOUT_MS`) covers dial → hello → server_info.
   * A wire-version mismatch surfaces as `IncompatibleProtocolError`, a
   * refused credential as `CredentialRefusedError`, and the account's own
   * refusals as `AccountError`.
   */
  static async connect(
    identity: ClientIdentity,
    computerKey: string,
    credentials: CredentialSource,
  ): Promise<Transport> {
    const startedAt = Date.now();
    const deadlineAt = startedAt + CONNECT_TIMEOUT_MS;
    const dialling = connectIrohWire(
      identity,
      computerKey,
      deadlineAt,
      CONNECT_TIMEOUT_MESSAGE,
    );
    let held: HeldCredential;
    try {
      held = await credentials.get();
    } catch (err) {
      void dialling.then(
        (wire) => wire.close(),
        () => undefined,
      );
      throw err;
    }
    const wire = await dialling;
    const wireMs = Date.now() - startedAt;
    try {
      await helloHandshake(
        wire,
        held.credential,
        deadlineAt,
        CONNECT_TIMEOUT_MESSAGE,
      );
    } catch (err) {
      if (err instanceof CredentialRefusedError) credentials.drop();
      wire.close();
      throw err;
    }
    const helloMs = Date.now() - startedAt - wireMs;
    const client = new Transport(
      wire,
      new Map(),
      { wireMs, helloMs },
      credentials,
    );
    client.installMessageHandlers();
    client.scheduleRenewal(held);
    return client;
  }

  /**
   * List one level of a directory on the daemon machine for the iOS
   * cwd / file picker. `path` accepts an absolute path or "~" / "~/...";
   * server expands. Options:
   *   - `includeFiles`: surface file entries (default: folders only)
   *   - `includeHidden`: surface dotfile entries (default: hidden)
   *
   * V0 leaves file `size` / `modifiedAt` undefined even when
   * `includeFiles=true` — the per-entry stat path is deferred. See
   * daemon's listDirectory handler header for the rationale.
   */
  async listDirectory(
    path: string,
    opts: { includeFiles?: boolean; includeHidden?: boolean } = {},
  ): Promise<{
    path: string;
    parent: string | null;
    entries: DirectoryEntry[];
  }> {
    const requestId = Crypto.randomUUID();
    const frame: { type: string; requestId: string } & Record<string, unknown> =
      { type: "listDirectory", requestId, path };
    if (opts.includeFiles !== undefined) frame.includeFiles = opts.includeFiles;
    if (opts.includeHidden !== undefined)
      frame.includeHidden = opts.includeHidden;
    const res = (await this.request(frame)) as {
      path: string;
      parent: string | null;
      entries: DirectoryEntry[];
    };
    return res;
  }

  /**
   * Bootstrap RPC for the picker — one call returns daemon machine's
   * HOME + (if they exist) Desktop / Documents shortcut paths +
   * recent-cwd candidates aggregated from session history. Callers
   * typically wrap in react-query with a long staleTime.
   */
  async getFilesystemRoots(): Promise<{
    home: string;
    desktop?: string;
    documents?: string;
    recentCwds: { path: string; lastUsedAt: string }[];
  }> {
    const requestId = Crypto.randomUUID();
    return (await this.request({
      type: "getFilesystemRoots",
      requestId,
    })) as {
      home: string;
      desktop?: string;
      documents?: string;
      recentCwds: { path: string; lastUsedAt: string }[];
    };
  }

  /** Every port the Mac's running servers listen on, across projects. */
  async getForwardPorts(): Promise<ForwardPort[]> {
    const res = (await this.request({
      type: "getForwardPorts",
      requestId: Crypto.randomUUID(),
    })) as { ports: ForwardPort[] };
    return res.ports;
  }

  /** The forward ports' change stream (no initial snapshot; that is
   *  `getForwardPorts`), like `subscribeGitStatus`. One subscriber. */
  async subscribeForwardPorts(
    onUpdate: (ports: ForwardPort[]) => void,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    this.forwardPortsCallback = onUpdate;
    try {
      await this.request({
        type: "subscribeForwardPorts",
        requestId: Crypto.randomUUID(),
      });
    } catch (err) {
      if (this.forwardPortsCallback === onUpdate)
        this.forwardPortsCallback = null;
      throw err;
    }
    return {
      unsubscribe: async () => {
        if (this.forwardPortsCallback !== onUpdate) return;
        this.forwardPortsCallback = null;
        await this.request({
          type: "unsubscribeForwardPorts",
          requestId: Crypto.randomUUID(),
        });
      },
    };
  }

  /**
   * The directory's servers' change stream (no initial snapshot). Watching
   * a directory is also what makes the daemon serve its tools to sessions
   * there (docs/preview-tool-v1.md). One subscriber per directory.
   */
  async subscribePreviews(
    directory: string,
    onUpdate: (entries: PreviewEntry[]) => void,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    this.previewsCallbacks.set(directory, onUpdate);
    try {
      await this.request({
        type: "subscribePreviews",
        requestId: Crypto.randomUUID(),
        directory,
      });
    } catch (err) {
      if (this.previewsCallbacks.get(directory) === onUpdate)
        this.previewsCallbacks.delete(directory);
      throw err;
    }
    return {
      unsubscribe: async () => {
        if (this.previewsCallbacks.get(directory) !== onUpdate) return;
        this.previewsCallbacks.delete(directory);
        await this.request({
          type: "unsubscribePreviews",
          requestId: Crypto.randomUUID(),
          directory,
        });
      },
    };
  }

  /**
   * Subscribe to the daemon's git watcher for a `cwd`: a pure change stream
   * (no initial snapshot). The status bar reads the repository from
   * opencode's `vcs` and takes each push as "changed, read again".
   * Returns an `unsubscribe` thunk. Mirrors the identity-checked cleanup;
   * transport close clears the map.
   */
  async subscribeGitStatus(
    cwd: string,
    onUpdate: GitStatusCallback,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    this.gitStatusCallbacks.set(cwd, onUpdate);
    try {
      const requestId = Crypto.randomUUID();
      await this.request({
        type: "subscribeGitStatus",
        requestId,
        cwd,
      });
    } catch (err) {
      if (this.gitStatusCallbacks.get(cwd) === onUpdate) {
        this.gitStatusCallbacks.delete(cwd);
      }
      throw err;
    }
    return {
      unsubscribe: () => this.unsubscribeGitStatusOwned(cwd, onUpdate),
    };
  }

  private async unsubscribeGitStatusOwned(
    cwd: string,
    owner: GitStatusCallback,
  ): Promise<void> {
    if (this.gitStatusCallbacks.get(cwd) !== owner) return;
    this.gitStatusCallbacks.delete(cwd);
    const requestId = Crypto.randomUUID();
    await this.request({
      type: "unsubscribeGitStatus",
      requestId,
      cwd,
    });
  }

  close(): void {
    this.intentionallyClosed = true;
    this.stopTimers();
    try {
      this.wire.close();
    } catch {
      // already closed
    }
  }

  // ─── Liveness probe ─────────────────────────────────────────────

  private startKeepalive(): void {
    this.pingIntervalId = setInterval(() => {
      // Previous ping still unanswered when the next tick arrives —
      // the pong deadline below will close first, so just skip.
      if (this.pongTimeoutId !== null) return;
      try {
        this.wire.send({ type: "ping", t: Date.now() });
      } catch {
        // Wire refused the write — it's dead; force the close path.
        this.probeFailed("ping send failed");
        return;
      }
      this.pongTimeoutId = setTimeout(
        () => this.probeFailed("pong timeout"),
        PONG_TIMEOUT_MS,
      );
    }, PING_INTERVAL_MS);
  }

  // ─── Credential renewal ─────────────────────────────────────────

  /**
   * The computer drops this device when its credential runs out, so bring
   * a new one before that. A renewal it refuses closes the connection, and
   * the reconnect starts over with a new credential.
   */
  private scheduleRenewal(held: HeldCredential): void {
    const dueAt = held.receivedAt + held.lifetimeMs * RENEW_AT;
    this.renewIn(Math.max(0, dueAt - Date.now()));
  }

  private renewIn(delayMs: number): void {
    this.renewTimeoutId = setTimeout(() => {
      this.renewTimeoutId = null;
      this.credentials.get({ fresh: true }).then(
        (held) => {
          if (this.closed) return;
          this.wire.send({
            type: "renew_credential",
            credential: held.credential,
          });
          this.scheduleRenewal(held);
        },
        (err: unknown) => {
          if (this.closed) return;
          console.warn("[transport] credential not renewed:", err);
          this.renewIn(RENEW_RETRY_MS);
        },
      );
    }, delayMs);
  }

  private stopTimers(): void {
    if (this.renewTimeoutId !== null) {
      clearTimeout(this.renewTimeoutId);
      this.renewTimeoutId = null;
    }
    this.stopKeepalive();
  }

  private stopKeepalive(): void {
    if (this.pingIntervalId !== null) {
      clearInterval(this.pingIntervalId);
      this.pingIntervalId = null;
    }
    if (this.pongTimeoutId !== null) {
      clearTimeout(this.pongTimeoutId);
      this.pongTimeoutId = null;
    }
  }

  /** Probe verdict: peer is silently dead. Close the wire — its close
   *  listener runs `onTransportClosed`, which fires onUnexpectedClose
   *  (intentionallyClosed is false) and the provider reconnects. */
  private probeFailed(reason: string): void {
    console.log(`[transport] liveness probe failed (${reason})`);
    this.stopKeepalive();
    try {
      this.wire.close();
    } catch {
      // already closed
    }
  }

  private request(
    frame: { type: string; requestId: string } & Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.pending.set(frame.requestId, { resolve, reject });
      try {
        // Serialization/framing/chunking is the wire's business. A
        // refused write fails THIS request, not the transport.
        this.wire.send(frame);
      } catch (err) {
        this.pending.delete(frame.requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Install the runtime frame router + close handler on the wire.
   *  Called by `connect` exactly once, right after the hello handshake
   *  settles (which cleared its own one-shot listeners). Frames arrive
   *  already decoded, reassembled and parsed — transport quirks like
   *  chunk envelopes or half-dead-PC detection live in the wire
   *  implementations. */
  private installMessageHandlers(): void {
    this.wire.setOnClose(() => this.onTransportClosed());
    this.startKeepalive();
    this.wire.setOnFrame((parsed) => {
      const frame = parsed as {
        type?: string;
        requestId?: string;
        message?: string;
        cwd?: string;
        ports?: ForwardPort[];
        directory?: string;
        entries?: PreviewEntry[];
        code?: string;
      };
      if (frame.type === "error" && frame.code === "unauthenticated") {
        // It closes the connection next, which starts a reconnect.
        this.credentials.drop();
        return;
      }
      // Liveness probe answer — clears the pong deadline armed by the
      // matching ping. Any pong counts; we don't correlate echoT.
      if (frame.type === "pong") {
        if (this.pongTimeoutId !== null) {
          clearTimeout(this.pongTimeoutId);
          this.pongTimeoutId = null;
        }
        return;
      }
      // Server-initiated "this folder changed". Routed by `cwd` — multiple
      // subscriptions on different workspaces share one connection.
      if (frame.type === "gitStatus" && typeof frame.cwd === "string") {
        this.gitStatusCallbacks.get(frame.cwd)?.();
        return;
      }
      if (frame.type === "forwardPorts" && frame.ports !== undefined) {
        this.forwardPortsCallback?.(frame.ports);
        return;
      }
      if (
        frame.type === "previews" &&
        typeof frame.directory === "string" &&
        frame.entries !== undefined
      ) {
        this.previewsCallbacks.get(frame.directory)?.(frame.entries);
        return;
      }
      if (!frame.requestId) return;
      const slot = this.pending.get(frame.requestId);
      if (!slot) return;
      this.pending.delete(frame.requestId);
      if (frame.type === "error") {
        slot.reject(new Error(frame.message ?? "daemon error"));
      } else {
        slot.resolve(frame);
      }
    });
  }

  private onTransportClosed(): void {
    this.closed = true;
    this.stopTimers();
    const err = new Error("daemon connection closed");
    for (const [, slot] of this.pending) slot.reject(err);
    this.pending.clear();
    this.gitStatusCallbacks.clear();
    this.forwardPortsCallback = null;
    this.previewsCallbacks.clear();
    if (!this.intentionallyClosed) {
      const cb = this.onUnexpectedClose;
      this.onUnexpectedClose = null;
      cb?.();
    }
  }
}

// ─── DaemonClient facade ────────────────────────────────────────────────

/**
 * Stable, long-lived public client. The Provider instantiates ONE per
 * app lifetime and consumers bind to it; the underlying `Transport`
 * comes and goes on transport reconnects without changing this object's
 * identity.
 *
 * Why this layer exists:
 *   - Removes the `client: DaemonClient | null` flicker every consumer
 *     used to gate on (the brief null between `_detachTransport` and
 *     the next `_attachTransport`). Consumers see a steady reference;
 *     RPCs await `readyPromise` internally.
 *
 * RPCs (`getFilesystemRoots`, `listDirectory`, etc.) are thin
 * pass-throughs that `await this.readyPromise` then dispatch to the
 * current transport. If a transport drops while a pass-through is
 * in-flight, the request rejects with "daemon connection closed" —
 * caller handles via react-query's retry or visible error state, same
 * as today.
 *
 * Consumers holding subscriptions (`subscribeGitStatus` — git status is
 * per-cwd and cheap to re-fetch, so there is no auto-resume) read
 * `connectionStatus`
 * from `useDaemonClient` and put IT in their useEffect deps. A
 * "offline" → "online" transition fires the effect's cleanup + re-run,
 * which lands a fresh subscribe on the new transport. No facade-side
 * machinery needed for this case.
 *
 * Lifecycle calls are leading-underscored — Provider is the only
 * legitimate caller. External consumers MUST NOT touch them.
 */
export class DaemonClient {
  private transport: Transport | null = null;
  private readyPromise: Promise<Transport>;
  private resolveReady!: (t: Transport) => void;

  constructor() {
    this.readyPromise = new Promise((r) => {
      this.resolveReady = r;
    });
  }

  /** Live diagnostics of the current transport, or null while offline.
   *  Poll from the Settings host panel — iroh samples rtt/paths fresh
   *  on every call. */
  transportDiagnostics(): TransportDiagnostics | null {
    return this.transport?.transportDiagnostics() ?? null;
  }

  /** Provider hook. Called after each successful Transport handshake;
   *  re-resolves the readyPromise. */
  _attachTransport(t: Transport): void {
    this.transport = t;
    this.resolveReady(t);
  }

  /** Provider hook. Called BEFORE the transport is closed, so the
   *  pending readyPromise gets re-armed before any RPC tries to resolve
   *  against a dead handle. */
  _detachTransport(): void {
    this.transport = null;
    // Re-arm readyPromise so any in-flight `await` blocks until the
    // next _attachTransport.
    this.readyPromise = new Promise((r) => {
      this.resolveReady = r;
    });
  }

  // ─── Pass-through RPCs (await readyPromise → dispatch) ────────────

  async listDirectory(
    path: string,
    opts?: { includeFiles?: boolean; includeHidden?: boolean },
  ): Promise<{
    path: string;
    parent: string | null;
    entries: DirectoryEntry[];
  }> {
    const t = await this.readyPromise;
    return t.listDirectory(path, opts);
  }

  async getFilesystemRoots(): Promise<{
    home: string;
    desktop?: string;
    documents?: string;
    recentCwds: { path: string; lastUsedAt: string }[];
  }> {
    const t = await this.readyPromise;
    return t.getFilesystemRoots();
  }

  /** Every port the Mac's running servers listen on (one-shot). */
  async getForwardPorts(): Promise<ForwardPort[]> {
    const t = await this.readyPromise;
    return t.getForwardPorts();
  }

  /**
   * Per-cwd git watcher subscribe — a pure change stream (the status bar
   * reads the repository from opencode). Pass-through to the current transport —
   * NO facade-managed registry (git status is cheap to re-fetch and per-cwd
   * subscriptions don't have the same continuity requirements as
   * transcript). Consumers re-subscribe on transport swap by including
   * `daemonClient.connectionEpoch` in their useEffect deps.
   */
  async subscribeGitStatus(
    cwd: string,
    onUpdate: () => void,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    const t = await this.readyPromise;
    return t.subscribeGitStatus(cwd, onUpdate);
  }

  /** A directory's servers' change stream on the current transport; like
   *  `subscribeGitStatus`, callers subscribe again after a reconnect. */
  async subscribePreviews(
    directory: string,
    onUpdate: (entries: PreviewEntry[]) => void,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    const t = await this.readyPromise;
    return t.subscribePreviews(directory, onUpdate);
  }

  /** The forward ports' change stream on the current transport; like
   *  `subscribeGitStatus`, callers subscribe again after a reconnect. */
  async subscribeForwardPorts(
    onUpdate: (ports: ForwardPort[]) => void,
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    const t = await this.readyPromise;
    return t.subscribeForwardPorts(onUpdate);
  }
}

// Shared-connection orchestration lives in `daemon-client-context.tsx` —
// this module exports primitives (Transport class + DaemonClient facade);
// the Context owns the connection lifecycle + status machine and drives the singleton
// below (attach / detach Transport).

/**
 * The app's one DaemonClient, as a module-level singleton.
 *
 * The facade is framework-agnostic (no React, no hooks; its constructor
 * just arms a readyPromise), and there is only ever one connection per
 * app process — so it lives at module scope, mirroring the TanStack Query
 * `queryClient`, and non-React code can reference it directly.
 *
 * React consumers still go through `useDaemonClient()` — the Provider
 * owns the connection lifecycle (connect / reconnect) and the status machine that drives UI, and merely attaches/detaches the
 * Transport on this singleton. Safe at module scope because RN is a
 * single-process, single-user runtime — the SSR "shared cache leaks
 * across requests" hazard that makes TanStack Query avoid module-global
 * clients on the server doesn't exist here.
 */
export const daemonClient = new DaemonClient();
