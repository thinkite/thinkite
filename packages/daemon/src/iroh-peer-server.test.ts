import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Connection, Endpoint, EndpointAddr } from "@number0/iroh";
import {
  type Command,
  IROH_HTTP_ALPN,
  IROH_RPC_ALPN,
  IROH_TCP_ALPN,
  PROTOCOL_VERSION,
} from "@thinkite/protocol";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { CommandContext } from "./command.ts";
import { type Identity, loadOrCreateIdentity } from "./identity.ts";
import { irohDuplex } from "./iroh-duplex.ts";
import { IrohPeerServer } from "./iroh-peer-server.ts";
import {
  hello,
  makeAccountService,
  readFrame,
  sendFrame,
  type TestAccountService,
} from "./testing/account.ts";

/**
 * Full-wire integration tests: a real second iroh endpoint (napi, same
 * process) dials the server. `minimal` preset on both sides = no relays,
 * no discovery — direct-dial by socket address, fully offline. A
 * throwaway key stands in for the account service.
 */

const RPC = Array.from(Buffer.from(IROH_RPC_ALPN));
const HTTP = Array.from(Buffer.from(IROH_HTTP_ALPN));
const TCP = Array.from(Buffer.from(IROH_TCP_ALPN));
const OWNER = "user-1";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // teardown best-effort
    }
  }
});

interface Harness {
  server: IrohPeerServer;
  identity: Identity;
  service: TestAccountService;
  logs: Array<{ event: string; data?: Record<string, unknown> }>;
  /** A credential the server accepts from `client`, unless overridden. */
  credentialFor(client: string, over?: Record<string, unknown>): string;
}

function makeHarness(opts?: {
  commandHandler?: (cmd: Command, ctx: CommandContext) => void | Promise<void>;
  clockSkewMs?: number;
  admissionWaitMs?: number;
}): Harness {
  const home = mkdtempSync(join(tmpdir(), "iroh-peer-test-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const identity = loadOrCreateIdentity(home);
  const service = makeAccountService();
  const logs: Harness["logs"] = [];
  const server = new IrohPeerServer({
    identity,
    ownerId: OWNER,
    serviceKeys: [service.publicKey],
    commandHandler: opts?.commandHandler,
    clockSkewMs: opts?.clockSkewMs,
    admissionWaitMs: opts?.admissionWaitMs ?? 200,
    preset: "minimal",
    log: (event, data) => logs.push({ event, data }),
  });
  cleanups.push(() => server.stop());
  return {
    server,
    identity,
    service,
    logs,
    credentialFor: (client, over = {}) =>
      service.mint({
        sub: OWNER,
        client,
        host: identity.publicKeyB64,
        ...over,
      }),
  };
}

async function makeClientEndpoint(): Promise<{
  ep: Endpoint;
  pubkeyB64: string;
}> {
  const b = Endpoint.builder();
  b.applyMinimal();
  b.secretKey(Array.from(randomBytes(32)));
  const ep = await b.bind();
  cleanups.push(() => ep.close());
  const pubkeyB64 = Buffer.from(Uint8Array.from(ep.id().toBytes())).toString(
    "base64url",
  );
  return { ep, pubkeyB64 };
}

/** Server's dialable address, with loopback fallbacks for wildcard binds. */
function dialAddr(server: IrohPeerServer): EndpointAddr {
  const addr = server.endpointAddr();
  const direct = addr.directAddresses();
  const loopback = direct
    .map((a) => a.slice(a.lastIndexOf(":")))
    .map((port) => `127.0.0.1${port}`);
  return new EndpointAddr(addr.id(), null, [...direct, ...loopback]);
}

/** One GET through an HTTP-tunnel connection; resolves with the status. */
function httpStatus(conn: Connection): Promise<number> {
  return conn.openBi().then((bi) => {
    const sock = irohDuplex(bi);
    return new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          createConnection: () => sock as never,
          method: "GET",
          path: "/global/health",
          headers: { host: "daemon.iroh" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
  });
}

describe("IrohPeerServer admission", () => {
  it("admits a device with a valid credential: hello → server_info, ping → pong", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const { bi, reply } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64),
    );
    expect(reply).toEqual({
      type: "server_info",
      protocolVersion: PROTOCOL_VERSION,
    });

    await sendFrame(bi, { type: "ping", t: 42 });
    expect(await readFrame(bi)).toMatchObject({ type: "pong", echoT: 42 });
    expect(h.server.authenticatedCount()).toBe(1);
  });

  const now = () => Math.floor(Date.now() / 1000);
  const refusals: Array<
    [
      reason: string,
      credential: (h: Harness, client: string) => string | undefined,
    ]
  > = [
    ["no_credential", () => undefined],
    ["malformed", () => "not-a-credential"],
    [
      "bad_signature",
      (h, client) =>
        makeAccountService().mint({
          sub: OWNER,
          client,
          host: h.identity.publicKeyB64,
        }),
    ],
    [
      "wrong_host",
      (h, client) => h.credentialFor(client, { host: "elsewhere" }),
    ],
    // Someone else's credential, replayed from this device.
    ["wrong_client", (h) => h.credentialFor("another-device-key")],
    // The host is signed in to a different account.
    ["wrong_owner", (h, client) => h.credentialFor(client, { sub: "user-2" })],
    ["expired", (h, client) => h.credentialFor(client, { exp: now() - 3600 })],
    [
      "not_yet_valid",
      (h, client) =>
        h.credentialFor(client, { iat: now() + 3600, exp: now() + 4200 }),
    ],
  ];

  it.each(refusals)(
    "refuses hello with reason %s and closes",
    async (reason, credential) => {
      const h = makeHarness();
      await h.server.start();
      const { ep, pubkeyB64 } = await makeClientEndpoint();

      const { conn, reply } = await hello(
        ep,
        dialAddr(h.server),
        credential(h, pubkeyB64),
      );
      expect(reply).toMatchObject({
        type: "error",
        code: "unauthenticated",
        reason,
      });
      // The QUIC close carries the same reason for a client that missed
      // the frame.
      expect(await conn.closed()).toContain(reason);
      expect(h.server.authenticatedCount()).toBe(0);
      expect(h.logs).toContainEqual({
        event: "iroh.peer.rejected",
        data: expect.objectContaining({ reason }),
      });
    },
  );

  it("tells an outdated client to update before looking at its credential", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep } = await makeClientEndpoint();

    const conn = await ep.connect(dialAddr(h.server), RPC);
    const bi = await conn.openBi();
    // A client from before credentials: old version, no credential.
    await sendFrame(bi, { type: "hello", protocolVersion: "0.4.0" });
    expect(await readFrame(bi)).toMatchObject({
      type: "error",
      code: "incompatible_protocol",
      protocolVersion: PROTOCOL_VERSION,
    });
    await conn.closed();
    expect(h.server.authenticatedCount()).toBe(0);
  });

  it("refuses any frame before hello", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep } = await makeClientEndpoint();

    const conn = await ep.connect(dialAddr(h.server), RPC);
    const bi = await conn.openBi();
    await sendFrame(bi, { type: "ping", t: 1 });
    expect(await readFrame(bi)).toMatchObject({
      type: "error",
      code: "incompatible_protocol",
    });
    await conn.closed();
  });

  it("never runs a command for a device that was not admitted", async () => {
    const seen: Command[] = [];
    const h = makeHarness({ commandHandler: (cmd) => void seen.push(cmd) });
    await h.server.start();
    const { ep } = await makeClientEndpoint();

    const { conn, bi } = await hello(
      ep,
      dialAddr(h.server),
      "not-a-credential",
    );
    // Sent right behind the refused hello; the write may or may not land
    // before the close, but it must not be dispatched either way.
    await sendFrame(bi, { type: "getFilesystemRoots", requestId: "r1" }).catch(
      () => undefined,
    );
    await conn.closed();
    expect(seen).toHaveLength(0);
  });
});

describe("IrohPeerServer credential lifetime", () => {
  it("drops a device when its credential expires", async () => {
    let disconnected = false;
    const h = makeHarness({
      clockSkewMs: 0,
      commandHandler: (_cmd, ctx) => {
        ctx.onDisconnect(() => {
          disconnected = true;
        });
      },
    });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const exp = Math.floor(Date.now() / 1000) + 2; // 1–2 s from now
    const { conn, bi, reply } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64, { exp }),
    );
    expect(reply).toMatchObject({ type: "server_info" });
    await sendFrame(bi, { type: "getFilesystemRoots", requestId: "r1" });

    expect(await readFrame(bi)).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "expired",
    });
    expect(await conn.closed()).toContain("expired");
    expect(Date.now()).toBeGreaterThanOrEqual(exp * 1000);
    expect(h.server.authenticatedCount()).toBe(0);
    await expect.poll(() => disconnected).toBe(true);
  });

  it("keeps a device that renews before expiry", async () => {
    const h = makeHarness({ clockSkewMs: 0 });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const exp = Math.floor(Date.now() / 1000) + 2;
    const { bi } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64, { exp }),
    );
    await sendFrame(bi, {
      type: "renew_credential",
      credential: h.credentialFor(pubkeyB64),
    });
    expect(await readFrame(bi)).toEqual({ type: "credential_renewed" });

    // Past the first credential's expiry, still in.
    await new Promise((r) => setTimeout(r, exp * 1000 - Date.now() + 300));
    await sendFrame(bi, { type: "ping", t: 7 });
    expect(await readFrame(bi)).toMatchObject({ type: "pong", echoT: 7 });
    expect(h.server.authenticatedCount()).toBe(1);
  });

  it("drops a device whose renewal is refused", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const { conn, bi } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64),
    );
    await sendFrame(bi, {
      type: "renew_credential",
      credential: h.credentialFor(pubkeyB64, { sub: "user-2" }),
    });
    expect(await readFrame(bi)).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "wrong_owner",
    });
    expect(await conn.closed()).toContain("wrong_owner");
    expect(h.server.authenticatedCount()).toBe(0);
  });
});

describe("IrohPeerServer tunnel admission", () => {
  it("refuses a tunnel connection from a device with no admitted RPC session", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep } = await makeClientEndpoint();

    for (const [alpn, event] of [
      [HTTP, "iroh.http.rejected"],
      [TCP, "iroh.tcp.rejected"],
    ] as const) {
      const conn = await ep.connect(dialAddr(h.server), alpn);
      expect(await conn.closed()).toContain("no_credential");
      expect(h.logs).toContainEqual({
        event,
        data: expect.objectContaining({ reason: "no_credential" }),
      });
    }
    expect(h.server.httpTunnelCount()).toBe(0);
    expect(h.server.tcpTunnelCounts().connections).toBe(0);
  });

  it("a refused hello does not admit the device's tunnels", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64, { sub: "user-2" }),
    );
    const conn = await ep.connect(dialAddr(h.server), HTTP);
    expect(await conn.closed()).toContain("no_credential");
    expect(h.server.httpTunnelCount()).toBe(0);
  });

  it("admits tunnels once the device's hello is accepted", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    await hello(ep, dialAddr(h.server), h.credentialFor(pubkeyB64));
    const conn = await ep.connect(dialAddr(h.server), HTTP);
    // No opencode behind this server: reaching the tunnel means 502.
    expect(await httpStatus(conn)).toBe(502);
    expect(h.server.httpTunnelCount()).toBe(1);
  });

  it("holds a tunnel that arrives just ahead of the hello", async () => {
    const h = makeHarness({ admissionWaitMs: 5_000 });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const conn = await ep.connect(dialAddr(h.server), HTTP);
    const status = httpStatus(conn);
    await new Promise((r) => setTimeout(r, 150));
    expect(h.server.httpTunnelCount()).toBe(0); // still waiting
    await hello(ep, dialAddr(h.server), h.credentialFor(pubkeyB64));
    expect(await status).toBe(502);
  });

  it("another device's admission does not open tunnels for this one", async () => {
    const h = makeHarness();
    await h.server.start();
    const admitted = await makeClientEndpoint();
    const stranger = await makeClientEndpoint();

    await hello(
      admitted.ep,
      dialAddr(h.server),
      h.credentialFor(admitted.pubkeyB64),
    );
    const conn = await stranger.ep.connect(dialAddr(h.server), HTTP);
    expect(await conn.closed()).toContain("no_credential");
  });

  it("closes a device's tunnels when its credential expires", async () => {
    const h = makeHarness({ clockSkewMs: 0 });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const exp = Math.floor(Date.now() / 1000) + 2;
    await hello(ep, dialAddr(h.server), h.credentialFor(pubkeyB64, { exp }));
    const httpConn = await ep.connect(dialAddr(h.server), HTTP);
    const tcpConn = await ep.connect(dialAddr(h.server), TCP);
    expect(await httpStatus(httpConn)).toBe(502);
    await expect.poll(() => h.server.tcpTunnelCounts().connections).toBe(1);

    expect(await httpConn.closed()).toContain("expired");
    expect(await tcpConn.closed()).toContain("expired");
    await expect.poll(() => h.server.httpTunnelCount()).toBe(0);
    await expect.poll(() => h.server.tcpTunnelCounts().connections).toBe(0);
  });
});

describe("IrohPeerServer RPC", () => {
  it("dispatches commands and fires onDisconnect on client close", async () => {
    const seen: Command[] = [];
    let disconnected = false;
    const h = makeHarness({
      commandHandler: (cmd, ctx) => {
        seen.push(cmd);
        ctx.onDisconnect(() => {
          disconnected = true;
        });
        ctx.send({
          type: "error",
          requestId: (cmd as { requestId: string }).requestId,
          code: "internal",
          message: "dispatched",
        });
      },
    });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const { conn, bi } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64),
    );
    await sendFrame(bi, { type: "getFilesystemRoots", requestId: "r1" });
    expect(await readFrame(bi)).toMatchObject({
      type: "error",
      requestId: "r1",
      message: "dispatched",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: "getFilesystemRoots" });

    conn.close(0n, []);
    await expect.poll(() => disconnected, { timeout: 5000 }).toBe(true);
    expect(h.server.authenticatedCount()).toBe(0);
  });

  it("carries a multi-megabyte frame in one piece", async () => {
    let captured: Command | null = null;
    const h = makeHarness({
      commandHandler: (cmd, ctx) => {
        captured = cmd;
        ctx.send({
          type: "error",
          requestId: (cmd as { requestId: string }).requestId,
          code: "internal",
          message: "x".repeat(200_000),
        });
      },
    });
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const { bi } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64),
    );
    const bigPath = "/汉字emoji🎏".repeat(20_000); // ~180k chars, multi-byte
    await sendFrame(bi, {
      type: "listDirectory",
      requestId: "big",
      path: bigPath,
    });
    const reply = await readFrame(bi);
    expect(reply).toMatchObject({ type: "error", requestId: "big" });
    expect((reply as { message: string }).message).toHaveLength(200_000);
    expect((captured as unknown as { path: string } | null)?.path).toBe(
      bigPath,
    );
  });

  it("stop() drops every connection the server holds", async () => {
    const h = makeHarness();
    await h.server.start();
    const { ep, pubkeyB64 } = await makeClientEndpoint();

    const { conn } = await hello(
      ep,
      dialAddr(h.server),
      h.credentialFor(pubkeyB64),
    );
    const tunnel = await ep.connect(dialAddr(h.server), HTTP);
    expect(await httpStatus(tunnel)).toBe(502);

    await h.server.stop();
    await conn.closed();
    await tunnel.closed();
    expect(h.server.authenticatedCount()).toBe(0);
    expect(h.server.httpTunnelCount()).toBe(0);
  });
});
