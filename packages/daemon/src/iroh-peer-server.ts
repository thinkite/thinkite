import type { KeyObject } from "node:crypto";
import type { BiStream, Connection, Endpoint, Incoming } from "@number0/iroh";
import {
  type ClientFrame,
  type Command,
  type CredentialRejectReason,
  type DaemonFrame,
  decodeWireFrameLength,
  decodeWireFramePayload,
  encodeWireFrame,
  IROH_CLOSE_UNAUTHENTICATED,
  IROH_HTTP_ALPN,
  IROH_RPC_ALPN,
  IROH_TCP_ALPN,
  isProtocolCompatible,
  PROTOCOL_VERSION,
  WIRE_FRAME_HEADER_BYTES,
} from "@thinkite/protocol";
import { parseClientFrame } from "./client-frame.ts";
import type { CommandContext, CommandHandler } from "./command.ts";
import {
  CREDENTIAL_CLOCK_SKEW_MS,
  verifyConnectCredential,
} from "./credential.ts";
import type { Identity } from "./identity.ts";
import { fingerprintFromPubkeyB64, seedFromPrivateKey } from "./identity.ts";
import { IrohHttpTunnel } from "./iroh-http-tunnel.ts";
import { IrohTcpTunnel } from "./iroh-tcp-tunnel.ts";
import type { ResolveOpencode } from "./opencode/service.ts";

/**
 * The daemon's remote transport: an iroh QUIC listener on the host
 * identity. It runs only while remote control is on, for one account —
 * the owner. Turning remote control off, or handing the host to another
 * account, stops this server and with it every connection.
 *
 *   - Identity: the QUIC handshake proves possession of the ed25519 key
 *     whose pubkey IS the EndpointId, so `conn.remoteId()` is
 *     authenticated by the transport itself. That says which device is
 *     calling, not whether it may come in.
 *   - Admission: a device comes in on a connect credential
 *     (protocol/credential.ts) signed by the account service for this
 *     host, this device key and the owner's account, presented in the
 *     RPC `hello` and checked offline. The host keeps no list of devices.
 *   - Tunnels: the HTTP and TCP ALPNs carry raw bytes and have no frame
 *     to put a credential in. A tunnel connection is admitted when its
 *     device key holds an admission won by an RPC `hello` — and loses it
 *     at the same moment the RPC stream does. One that arrives just ahead
 *     of the `hello` waits a few seconds for it.
 *   - Expiry: an admission lasts as long as the credential. The device
 *     extends it with `renew_credential`; if it does not, every
 *     connection it holds is closed with reason `expired`.
 *   - Framing: one client-opened bi-stream per connection carries
 *     length-prefixed JSON frames (see protocol/wire-frame.ts).
 */

/** QUIC application close codes (u62, surfaced to the peer). */
const CLOSE_OK = 0n;
const CLOSE_UNAUTHENTICATED = BigInt(IROH_CLOSE_UNAUTHENTICATED);
const CLOSE_PROTOCOL_ERROR = 2n;

/**
 * Max time from connection-accepted to hello-verified. The QUIC
 * handshake is already done by accept time, so this only bounds a peer
 * that connects and then stalls before opening the RPC stream or
 * sending `hello`.
 */
const HELLO_TIMEOUT_MS = 10_000;

/**
 * How long a tunnel connection waits for its device's RPC `hello` to win
 * an admission. A phone coming back from the background redials all its
 * connections at once, and the tunnel can land first.
 */
const ADMISSION_WAIT_MS = 5_000;

/**
 * How long a connection being turned away is kept open for the peer to
 * receive the frame that says why.
 */
const FAREWELL_TIMEOUT_MS = 2_000;

/** setTimeout's ceiling; a longer delay fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface IrohPeerServerOptions {
  /** Host's long-lived ed25519 identity — doubles as the iroh secret
   *  key, so the EndpointId clients dial IS the host public key. */
  identity: Identity;
  /** The account remote control is on for. Only its credentials pass. */
  ownerId: string;
  /** Account service public keys that may sign credentials. */
  serviceKeys: readonly KeyObject[];
  /** Invoked for each application command after the handshake. */
  commandHandler?: CommandHandler;
  /**
   * Resolver for the opencode server the HTTP ALPN (`thinkite/http/1`)
   * tunnels to. Called per tunneled request; omitting it leaves the
   * tunnel in place but answering 502 to every request.
   */
  opencode?: ResolveOpencode;
  /**
   * Endpoint preset. "n0" (default) = production relays + pkarr
   * discovery. "minimal" = no external services — tests dial by direct
   * address, offline.
   */
  preset?: "n0" | "minimal";
  /** Tolerance between this host's clock and the service's. */
  clockSkewMs?: number;
  /** How long a tunnel connection waits for its device's `hello`. */
  admissionWaitMs?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/** A device key's standing: in until `expiresAtMs`, unless renewed. */
interface Admission {
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
  /** Tunnel connections riding on it, closed when it ends. */
  tunnels: Set<Connection>;
}

interface PeerSlot {
  /** `conn.stableId()` — unique per connection within this endpoint. */
  key: number;
  conn: Connection;
  bi: BiStream;
  /** base64url raw pubkey == remote EndpointId bytes. */
  clientPubkey: string;
  fingerprint: string;
  /** True once `hello` passed the version and credential checks. */
  admitted: boolean;
  /** Turned away and on its way out: nothing it sends is acted on and
   *  nothing more is sent to it. */
  closing: boolean;
  /** Reaps peers that connect but never complete `hello`. */
  helloTimeoutId: ReturnType<typeof setTimeout> | null;
  /**
   * Serializes writeAll calls — concurrent writes on one QUIC stream
   * would interleave bytes mid-frame. Each send chains onto the tail;
   * a failed write closes the peer (byte-stream framing can't resync).
   */
  writeChain: Promise<void>;
  disconnectCallbacks: Array<() => void>;
  scratch: Map<string, unknown>;
}

export class IrohPeerServer {
  private endpoint: Endpoint | null = null;
  private readonly peers = new Map<number, PeerSlot>();
  private stopped = false;
  private readonly identity: Identity;
  private readonly ownerId: string;
  private readonly serviceKeys: readonly KeyObject[];
  private readonly commandHandler?: CommandHandler;
  private readonly preset: "n0" | "minimal";
  private readonly clockSkewMs: number;
  private readonly admissionWaitMs: number;
  /** Device keys currently let in, by base64url pubkey. */
  private readonly admissions = new Map<string, Admission>();
  /** Tunnel connections waiting for their device's `hello`. */
  private readonly admissionWaiters = new Map<
    string,
    Set<(admitted: boolean) => void>
  >();
  private readonly log: NonNullable<IrohPeerServerOptions["log"]>;
  /** HTTP ALPN surface: one bi-stream per HTTP/1.1 connection. */
  private readonly tunnel: IrohHttpTunnel;
  /** TCP ALPN surface: one bi-stream per TCP connection to a Mac port. */
  private readonly tcpTunnel: IrohTcpTunnel;

  constructor(options: IrohPeerServerOptions) {
    this.identity = options.identity;
    this.ownerId = options.ownerId;
    this.serviceKeys = options.serviceKeys;
    this.commandHandler = options.commandHandler;
    this.preset = options.preset ?? "n0";
    this.clockSkewMs = options.clockSkewMs ?? CREDENTIAL_CLOCK_SKEW_MS;
    this.admissionWaitMs = options.admissionWaitMs ?? ADMISSION_WAIT_MS;
    this.log = options.log ?? (() => undefined);
    this.tunnel = new IrohHttpTunnel({
      opencode:
        options.opencode ??
        (async () => {
          throw new Error("opencode is not configured on this daemon");
        }),
      log: this.log,
    });
    this.tcpTunnel = new IrohTcpTunnel({ log: this.log });
  }

  /**
   * Bind the endpoint and start accepting. Resolves once bound (accept
   * loop continues in the background). The napi binding is imported
   * lazily so a missing/broken native module degrades to "iroh listener
   * unavailable" instead of failing daemon boot — the caller logs the
   * rejection; the desktop GUI still works over the in-process surface.
   */
  async start(): Promise<void> {
    if (this.endpoint) throw new Error("IrohPeerServer already started");
    const { Endpoint } = await import("@number0/iroh");

    const b = Endpoint.builder();
    if (this.preset === "n0") b.applyN0();
    else b.applyMinimal();
    b.secretKey(Array.from(seedFromPrivateKey(this.identity.privateKey)));
    b.alpns([
      Array.from(Buffer.from(IROH_RPC_ALPN)),
      Array.from(Buffer.from(IROH_HTTP_ALPN)),
      Array.from(Buffer.from(IROH_TCP_ALPN)),
    ]);
    const ep = await b.bind();
    if (this.stopped) {
      // stop() raced the bind — don't leak the endpoint.
      await ep.close();
      return;
    }
    this.endpoint = ep;
    this.log("iroh.listening", {
      endpointId: ep.id().toString(),
      alpn: IROH_RPC_ALPN,
      httpAlpn: IROH_HTTP_ALPN,
      tcpAlpn: IROH_TCP_ALPN,
    });
    void this.acceptLoop(ep);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const peer of [...this.peers.values()]) {
      this.closePeer(peer, "shutdown");
    }
    this.peers.clear();
    for (const admission of this.admissions.values()) {
      clearTimeout(admission.timer);
    }
    this.admissions.clear();
    for (const waiters of [...this.admissionWaiters.values()]) {
      for (const done of [...waiters]) done(false);
    }
    // Close tunnel connections + the proxy before the endpoint goes away.
    this.tunnel.stop();
    this.tcpTunnel.stop();
    if (this.endpoint) {
      const ep = this.endpoint;
      this.endpoint = null;
      try {
        await ep.close();
      } catch {
        // ignore
      }
    }
  }

  /** RPC peers whose credential was accepted. */
  authenticatedCount(): number {
    let n = 0;
    for (const peer of this.peers.values()) if (peer.admitted) n += 1;
    return n;
  }

  /** Active HTTP-tunnel connections (admitted through the same check). */
  httpTunnelCount(): number {
    return this.tunnel.activeConnections();
  }

  /** Active TCP-tunnel connections and the sockets they hold open. */
  tcpTunnelCounts(): { connections: number; sockets: number } {
    return {
      connections: this.tcpTunnel.activeConnections(),
      sockets: this.tcpTunnel.activeSockets(),
    };
  }

  /** Test hook: the bound endpoint's dialable address (id + direct addrs). */
  endpointAddr() {
    if (!this.endpoint) throw new Error("IrohPeerServer not started");
    return this.endpoint.addr();
  }

  // ─── Accept path ─────────────────────────────────────────────────

  private async acceptLoop(ep: Endpoint): Promise<void> {
    for (;;) {
      let incoming: Incoming | null;
      try {
        incoming = await ep.acceptNext();
      } catch (err) {
        if (!this.stopped) {
          this.log("iroh.accept_loop_error", {
            error: (err as Error).message,
          });
        }
        return;
      }
      if (!incoming) return; // endpoint closed
      void this.handleIncoming(incoming).catch((err: unknown) => {
        // Handshake-phase failures (peer vanished mid-accept, stream
        // never opened…) are per-connection noise, not server errors.
        this.log("iroh.incoming_error", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private async handleIncoming(incoming: Incoming): Promise<void> {
    const accepting = await incoming.accept();
    const conn = await accepting.connect();

    // ALPN dispatch: the same endpoint hosts the RPC stream and both
    // tunnels. The negotiated ALPN is fixed by the QUIC handshake
    // (`Connection.alpn()` is synchronous once connected).
    const alpn = Buffer.from(Uint8Array.from(conn.alpn())).toString();
    const isHttp = alpn === IROH_HTTP_ALPN;
    const isTcp = alpn === IROH_TCP_ALPN;

    // remoteId is authenticated by the QUIC handshake itself (the peer
    // proved possession of the matching secret key). It names the device;
    // the credential decides whether it comes in.
    const clientPubkey = Buffer.from(
      Uint8Array.from(conn.remoteId().toBytes()),
    ).toString("base64url");
    const fingerprint = fingerprintFromPubkeyB64(clientPubkey);

    if (isHttp || isTcp) {
      // Tunnels ride on the admission the device's RPC `hello` won.
      const admission = await this.awaitAdmission(clientPubkey);
      if (!admission) {
        this.log(isHttp ? "iroh.http.rejected" : "iroh.tcp.rejected", {
          fingerprint,
          reason: "no_credential",
        });
        closeUnauthenticated(conn, "no_credential");
        return;
      }
      admission.tunnels.add(conn);
      const serving = isHttp
        ? this.tunnel.serveConnection(conn)
        : this.tcpTunnel.serveConnection(conn);
      // The tunnel accepts bi-streams itself; not awaited so the accept
      // loop keeps serving other connections.
      void serving.finally(() => admission.tunnels.delete(conn));
      return;
    }

    // ── RPC stream ──
    // The client opens the bi-stream and speaks first (hello), so
    // acceptBi resolves as soon as its first bytes arrive. The hello
    // timeout below covers a peer that connects and then goes silent —
    // it closes the conn, which rejects this await and any pending read.
    const helloTimeoutId = setTimeout(() => {
      const slot = this.peers.get(conn.stableId());
      if (slot && !slot.admitted) {
        this.closePeer(slot, "hello timeout");
      } else if (!slot) {
        // acceptBi still pending — no slot yet; close the conn directly.
        try {
          conn.close(CLOSE_PROTOCOL_ERROR, Array.from(Buffer.from("timeout")));
        } catch {
          // ignore
        }
      }
    }, HELLO_TIMEOUT_MS);

    let bi: BiStream;
    try {
      bi = await conn.acceptBi();
    } catch (err) {
      clearTimeout(helloTimeoutId);
      throw err;
    }

    const slot: PeerSlot = {
      key: conn.stableId(),
      conn,
      bi,
      clientPubkey,
      fingerprint,
      admitted: false,
      closing: false,
      helloTimeoutId,
      writeChain: Promise.resolve(),
      disconnectCallbacks: [],
      scratch: new Map(),
    };
    this.peers.set(slot.key, slot);
    this.log("iroh.peer.connected", { fingerprint: slot.fingerprint });

    // Transport-level death watch (peer crash, network loss past QUIC's
    // idle timeout, explicit close). closePeer is idempotent, so this
    // coexists with the read loop's error path racing it.
    void conn
      .closed()
      .then((reason) => this.closePeer(slot, `connection closed: ${reason}`))
      .catch(() => this.closePeer(slot, "connection closed"));

    void this.readLoop(slot).catch((err: unknown) => {
      this.closePeer(
        slot,
        `read error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  // ─── Frame read loop + dispatch ──────────────────────────────────

  private async readLoop(slot: PeerSlot): Promise<void> {
    const recv = slot.bi.recv;
    for (;;) {
      // readExact rejects on stream end/reset — that's the loop's exit,
      // surfaced through the catch in handleIncoming.
      const header = await recv.readExact(WIRE_FRAME_HEADER_BYTES);
      const length = decodeWireFrameLength(Uint8Array.from(header));
      const body = await recv.readExact(length);
      if (!this.peers.has(slot.key)) return; // closed while reading
      this.onFrame(slot, decodeWireFramePayload(Uint8Array.from(body)));
    }
  }

  private onFrame(slot: PeerSlot, json: string): void {
    if (slot.closing) return;
    let frame: ClientFrame;
    try {
      frame = parseClientFrame(JSON.parse(json));
    } catch (err) {
      this.log("iroh.peer.bad_frame", {
        fingerprint: slot.fingerprint,
        error: (err as Error).message,
      });
      // Malformed-frame policy: drop the frame, keep the channel — the
      // framing is intact, only the JSON was bad. A peer that never
      // sends a valid `hello` is reaped by the hello timeout.
      return;
    }

    // ── Handshake: wire version, then credential ──
    if (frame.type === "hello") {
      if (slot.admitted) return; // re-hello: ignore
      if (!isProtocolCompatible(frame.protocolVersion)) {
        this.log("iroh.peer.version_mismatch", {
          fingerprint: slot.fingerprint,
          clientProtocolVersion: frame.protocolVersion,
          daemonProtocolVersion: PROTOCOL_VERSION,
        });
        this.send(slot, {
          type: "error",
          code: "incompatible_protocol",
          message: `client protocol ${frame.protocolVersion} is not compatible with daemon ${PROTOCOL_VERSION}`,
          protocolVersion: PROTOCOL_VERSION,
        });
        this.closePeerAfterFlush(slot, "incompatible wire protocol");
        return;
      }
      // Version first: a client from before credentials is told to
      // update, not that it is unauthenticated.
      const verdict = this.checkCredential(slot, frame.credential);
      if (!verdict.ok) {
        this.refusePeer(slot, verdict.reason);
        return;
      }
      slot.admitted = true;
      if (slot.helloTimeoutId) {
        clearTimeout(slot.helloTimeoutId);
        slot.helloTimeoutId = null;
      }
      this.admit(slot.clientPubkey, verdict.expiresAtMs);
      this.send(slot, {
        type: "server_info",
        protocolVersion: PROTOCOL_VERSION,
      });
      this.log("iroh.peer.admitted", {
        fingerprint: slot.fingerprint,
        protocolVersion: frame.protocolVersion,
      });
      return;
    }

    if (!slot.admitted) {
      this.log("iroh.peer.pre_hello_frame", {
        fingerprint: slot.fingerprint,
        frameType: frame.type,
      });
      this.send(slot, {
        type: "error",
        code: "incompatible_protocol",
        message: "hello required before any other frame",
      });
      this.closePeerAfterFlush(slot, "frame before hello");
      return;
    }

    if (frame.type === "ping") {
      this.send(slot, { type: "pong", t: Date.now(), echoT: frame.t });
      return;
    }

    if (frame.type === "renew_credential") {
      const verdict = this.checkCredential(slot, frame.credential);
      if (!verdict.ok) {
        // A device that presents a bad credential loses its standing
        // outright, not just this stream.
        this.revoke(slot.clientPubkey, verdict.reason);
        return;
      }
      this.admit(slot.clientPubkey, verdict.expiresAtMs);
      this.send(slot, { type: "credential_renewed" });
      return;
    }

    const handler = this.commandHandler;
    if (!handler) {
      this.log("iroh.peer.unhandled", {
        fingerprint: slot.fingerprint,
        frameType: frame.type,
      });
      return;
    }
    const cmd = frame as Command;
    const ctx: CommandContext = {
      send: (f) => this.send(slot, f),
      fingerprint: slot.fingerprint,
      onDisconnect: (cb) => slot.disconnectCallbacks.push(cb),
      state: slot.scratch,
    };
    Promise.resolve()
      .then(() => handler(cmd, ctx))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.log("iroh.peer.handler_error", {
          fingerprint: slot.fingerprint,
          frameType: frame.type,
          error: message,
        });
        const requestId =
          "requestId" in cmd
            ? (cmd as { requestId?: string }).requestId
            : undefined;
        this.send(slot, {
          type: "error",
          requestId,
          code: "internal",
          message: `handler error: ${message}`,
        });
      });
  }

  // ─── Send / close ────────────────────────────────────────────────

  private send(slot: PeerSlot, frame: DaemonFrame): void {
    if (!this.peers.has(slot.key) || slot.closing) return;
    let bytes: Uint8Array;
    try {
      bytes = encodeWireFrame(JSON.stringify(frame));
    } catch (err) {
      this.log("iroh.peer.send.encode_error", {
        fingerprint: slot.fingerprint,
        error: (err as Error).message,
      });
      return;
    }
    // napi writeAll takes Array<number> — a transient number[] copy of
    // the frame. Fine for RPC-sized frames; revisit if profiling shows
    // multi-MB subscribe responses hurting.
    slot.writeChain = slot.writeChain
      .then(() => slot.bi.send.writeAll(Array.from(bytes)))
      .catch((err: unknown) => {
        // A failed write means the stream is broken mid-frame — the
        // peer can't parse anything after it. Close; reconnect recovers.
        this.closePeer(
          slot,
          `write error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  // ─── Admission ───────────────────────────────────────────────────

  private checkCredential(slot: PeerSlot, credential: string | undefined) {
    return verifyConnectCredential(credential, {
      serviceKeys: this.serviceKeys,
      ownerId: this.ownerId,
      hostPublicKey: this.identity.publicKeyB64,
      clientPublicKey: slot.clientPubkey,
      now: Date.now(),
      clockSkewMs: this.clockSkewMs,
    });
  }

  /** Let a device key in until `expiresAtMs`, or extend its stay. */
  private admit(clientPubkey: string, expiresAtMs: number): void {
    const existing = this.admissions.get(clientPubkey);
    if (existing) clearTimeout(existing.timer);
    const admission: Admission = {
      expiresAtMs,
      tunnels: existing?.tunnels ?? new Set(),
      timer: this.expiryTimer(clientPubkey, expiresAtMs),
    };
    this.admissions.set(clientPubkey, admission);
    const waiters = this.admissionWaiters.get(clientPubkey);
    if (waiters) for (const done of [...waiters]) done(true);
  }

  private expiryTimer(
    clientPubkey: string,
    expiresAtMs: number,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => {
        const admission = this.admissions.get(clientPubkey);
        if (!admission) return;
        if (Date.now() < admission.expiresAtMs) {
          // The delay was clamped; not due yet.
          admission.timer = this.expiryTimer(
            clientPubkey,
            admission.expiresAtMs,
          );
          return;
        }
        this.revoke(clientPubkey, "expired");
      },
      Math.min(Math.max(expiresAtMs - Date.now(), 0), MAX_TIMER_MS),
    );
    timer.unref();
    return timer;
  }

  /** End a device key's stay: its RPC streams and tunnels all close. */
  private revoke(clientPubkey: string, reason: CredentialRejectReason): void {
    const admission = this.admissions.get(clientPubkey);
    if (admission) {
      clearTimeout(admission.timer);
      this.admissions.delete(clientPubkey);
      for (const conn of admission.tunnels) closeUnauthenticated(conn, reason);
      admission.tunnels.clear();
    }
    for (const peer of [...this.peers.values()]) {
      if (peer.clientPubkey === clientPubkey) this.refusePeer(peer, reason);
    }
  }

  /** The device's admission, waiting briefly for a `hello` in flight. */
  private awaitAdmission(clientPubkey: string): Promise<Admission | null> {
    const current = this.admissions.get(clientPubkey);
    if (current || this.stopped || this.admissionWaitMs <= 0) {
      return Promise.resolve(current ?? null);
    }
    return new Promise((resolve) => {
      const waiters =
        this.admissionWaiters.get(clientPubkey) ??
        new Set<(admitted: boolean) => void>();
      this.admissionWaiters.set(clientPubkey, waiters);
      const done = (admitted: boolean) => {
        clearTimeout(timer);
        waiters.delete(done);
        if (waiters.size === 0) this.admissionWaiters.delete(clientPubkey);
        resolve(admitted ? (this.admissions.get(clientPubkey) ?? null) : null);
      };
      const timer = setTimeout(() => done(false), this.admissionWaitMs);
      timer.unref();
      waiters.add(done);
    });
  }

  /** Tell an RPC peer why it is refused, then close it with that reason. */
  private refusePeer(slot: PeerSlot, reason: CredentialRejectReason): void {
    if (slot.closing) return;
    this.log("iroh.peer.rejected", {
      fingerprint: slot.fingerprint,
      reason,
    });
    this.send(slot, {
      type: "error",
      code: "unauthenticated",
      message: `credential refused: ${reason}`,
      reason,
    });
    this.closePeerAfterFlush(slot, reason, CLOSE_UNAUTHENTICATED);
  }

  /**
   * Close once the peer has what was already sent — the error frame that
   * says why it is being turned away. Closing a QUIC connection discards
   * stream data still in flight, so a close right behind the write can
   * overtake it: finish the stream and wait for the peer to acknowledge
   * all of it, for a bounded time.
   */
  private closePeerAfterFlush(
    slot: PeerSlot,
    reason: string,
    code: bigint = CLOSE_OK,
  ): void {
    if (slot.closing) return;
    slot.closing = true;
    const delivered = slot.writeChain.then(async () => {
      await slot.bi.send.finish();
      await slot.bi.send.stopped();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FAREWELL_TIMEOUT_MS);
      timer.unref();
    });
    void Promise.race([delivered.catch(() => undefined), timeout]).then(() => {
      clearTimeout(timer);
      this.closePeer(slot, reason, code);
    });
  }

  private closePeer(
    slot: PeerSlot,
    reason: string,
    code: bigint = CLOSE_OK,
  ): void {
    if (!this.peers.delete(slot.key)) return;
    if (slot.helloTimeoutId) {
      clearTimeout(slot.helloTimeoutId);
      slot.helloTimeoutId = null;
    }
    for (const cb of slot.disconnectCallbacks) {
      try {
        cb();
      } catch (err) {
        this.log("iroh.peer.cleanup_error", {
          fingerprint: slot.fingerprint,
          error: (err as Error).message,
        });
      }
    }
    try {
      slot.conn.close(
        code,
        code === CLOSE_OK ? [] : Array.from(Buffer.from(reason)),
      );
    } catch {
      // already closed
    }
    this.log("iroh.peer.closed", {
      fingerprint: slot.fingerprint,
      reason,
    });
  }
}

function closeUnauthenticated(
  conn: Connection,
  reason: CredentialRejectReason,
): void {
  try {
    conn.close(CLOSE_UNAUTHENTICATED, Array.from(Buffer.from(reason)));
  } catch {
    // already closed
  }
}
