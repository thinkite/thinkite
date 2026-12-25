import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Endpoint, EndpointAddr } from "@number0/iroh";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { type Identity, loadOrCreateIdentity } from "./identity.ts";
import { IrohPeerServer } from "./iroh-peer-server.ts";
import {
  loadRemoteControlState,
  saveRemoteControlState,
} from "./remote-control-state.ts";
import {
  createRemoteControl,
  type RemoteControlHandle,
} from "./remote-control.ts";
import { hello, makeAccountService } from "./testing/account.ts";

/**
 * The on/off switch, driven the way the desktop will drive it, with real
 * iroh endpoints (`minimal` preset, offline) so "off" is checked on the
 * wire: the connections a device holds actually close.
 */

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

const service = makeAccountService();

function makeHome(): { home: string; identity: Identity } {
  const home = mkdtempSync(join(tmpdir(), "remote-control-test-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return { home, identity: loadOrCreateIdentity(home) };
}

function makeRemoteControl(
  home: string,
  identity: Identity,
  over: Partial<Parameters<typeof createRemoteControl>[0]> = {},
): RemoteControlHandle {
  const rc = createRemoteControl({
    home,
    canVerify: true,
    createServer: (ownerId) =>
      new IrohPeerServer({
        identity,
        ownerId,
        serviceKeys: [service.publicKey],
        preset: "minimal",
        admissionWaitMs: 200,
      }),
    ...over,
  });
  cleanups.push(() => rc.shutdown());
  return rc;
}

async function makeDevice() {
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

function dialAddr(rc: RemoteControlHandle): EndpointAddr {
  const server = rc.server();
  if (!server) throw new Error("not listening");
  const addr = server.endpointAddr();
  const direct = addr.directAddresses();
  const loopback = direct
    .map((a) => a.slice(a.lastIndexOf(":")))
    .map((port) => `127.0.0.1${port}`);
  return new EndpointAddr(addr.id(), null, [...direct, ...loopback]);
}

const OFF = {
  available: true,
  enabled: false,
  ownerId: null,
  listening: false,
};

describe("remote control", () => {
  it("is off until enabled: no listener, nothing on disk", () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    expect(rc.status()).toEqual(OFF);
    expect(rc.server()).toBeNull();
    expect(loadRemoteControlState(home)).toBeNull();
  });

  it("enable starts listening for the owner and remembers it", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    await rc.enable("user-1");

    expect(rc.status()).toEqual({
      available: true,
      enabled: true,
      ownerId: "user-1",
      listening: true,
    });
    expect(loadRemoteControlState(home)).toEqual({ ownerId: "user-1" });

    const device = await makeDevice();
    const { reply } = await hello(
      device.ep,
      dialAddr(rc),
      service.mint({
        sub: "user-1",
        client: device.pubkeyB64,
        host: identity.publicKeyB64,
      }),
    );
    expect(reply).toMatchObject({ type: "server_info" });
    expect(rc.server()?.authenticatedCount()).toBe(1);
  });

  it("disable drops the connected device, stops listening and forgets the owner", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    await rc.enable("user-1");
    const device = await makeDevice();
    const { conn } = await hello(
      device.ep,
      dialAddr(rc),
      service.mint({
        sub: "user-1",
        client: device.pubkeyB64,
        host: identity.publicKeyB64,
      }),
    );

    await rc.disable();
    await conn.closed(); // dropped at once, not at credential expiry
    expect(rc.status()).toEqual(OFF);
    expect(rc.server()).toBeNull();
    expect(loadRemoteControlState(home)).toBeNull();
  });

  it("a new owner drops the previous owner's device and takes over", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    await rc.enable("user-1");
    const device = await makeDevice();
    const credential = (sub: string) =>
      service.mint({
        sub,
        client: device.pubkeyB64,
        host: identity.publicKeyB64,
      });
    const first = await hello(device.ep, dialAddr(rc), credential("user-1"));
    expect(first.reply).toMatchObject({ type: "server_info" });

    await rc.enable("user-2");
    await first.conn.closed();
    expect(rc.status()).toMatchObject({ ownerId: "user-2", listening: true });
    expect(loadRemoteControlState(home)).toEqual({ ownerId: "user-2" });

    // The old owner's still-valid credential no longer gets in.
    const stale = await hello(device.ep, dialAddr(rc), credential("user-1"));
    expect(stale.reply).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "wrong_owner",
    });
    const fresh = await hello(device.ep, dialAddr(rc), credential("user-2"));
    expect(fresh.reply).toMatchObject({ type: "server_info" });
  });

  it("enabling again for the same owner keeps the connections it has", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    await rc.enable("user-1");
    const server = rc.server();
    await rc.enable("user-1");
    expect(rc.server()).toBe(server);
  });

  it("resumes after a restart, and stays off if it was off", async () => {
    const { home, identity } = makeHome();
    const first = makeRemoteControl(home, identity);
    await first.resume();
    expect(first.status()).toEqual(OFF);

    await first.enable("user-1");
    await first.shutdown(); // the daemon exits; the state stays on disk
    expect(first.status()).toEqual(OFF);
    expect(loadRemoteControlState(home)).toEqual({ ownerId: "user-1" });

    const second = makeRemoteControl(home, identity);
    await second.resume();
    expect(second.status()).toEqual({
      available: true,
      enabled: true,
      ownerId: "user-1",
      listening: true,
    });
  });

  it("does not resume once disabled", async () => {
    const { home, identity } = makeHome();
    const first = makeRemoteControl(home, identity);
    await first.enable("user-1");
    await first.disable();

    const second = makeRemoteControl(home, identity);
    await second.resume();
    expect(second.status()).toEqual(OFF);
  });

  it("refuses to turn on with no account service key or no owner", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity, { canVerify: false });
    await expect(rc.enable("user-1")).rejects.toThrow(/account service key/);
    expect(rc.status()).toEqual({ ...OFF, available: false });
    expect(loadRemoteControlState(home)).toBeNull();

    const ok = makeRemoteControl(home, identity);
    await expect(ok.enable("")).rejects.toThrow(/owner/);
    expect(ok.status()).toEqual(OFF);
  });

  it("stays on, not listening, when the listener cannot start", async () => {
    const { home, identity } = makeHome();
    let broken = true;
    const rc = makeRemoteControl(home, identity, {
      createServer: (ownerId) => {
        const server = new IrohPeerServer({
          identity,
          ownerId,
          serviceKeys: [service.publicKey],
          preset: "minimal",
        });
        if (broken) {
          server.start = () => Promise.reject(new Error("bind failed"));
        }
        return server;
      },
    });
    await expect(rc.enable("user-1")).rejects.toThrow("bind failed");
    expect(rc.status()).toEqual({
      available: true,
      enabled: true,
      ownerId: "user-1",
      listening: false,
    });
    // Remembered, so the next start retries.
    expect(loadRemoteControlState(home)).toEqual({ ownerId: "user-1" });

    broken = false;
    await rc.enable("user-1");
    expect(rc.status()).toMatchObject({ listening: true });
  });

  it("applies rapid toggles in the order they were made", async () => {
    const { home, identity } = makeHome();
    const rc = makeRemoteControl(home, identity);
    const done = Promise.all([
      rc.enable("user-1"),
      rc.disable(),
      rc.enable("user-2"),
    ]);
    await done;
    expect(rc.status()).toEqual({
      available: true,
      enabled: true,
      ownerId: "user-2",
      listening: true,
    });
    expect(loadRemoteControlState(home)).toEqual({ ownerId: "user-2" });
  });
});

describe("remote control state file", () => {
  it("is private to the user", () => {
    const { home } = makeHome();
    saveRemoteControlState(home, { ownerId: "user-1" });
    const path = join(home, "remote-control.json");
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("counts an unreadable file as off", () => {
    const { home } = makeHome();
    const path = join(home, "remote-control.json");
    for (const content of [
      "not json",
      "{}",
      JSON.stringify({ version: 2, ownerId: "user-1" }),
      JSON.stringify({ version: 1, ownerId: "" }),
    ]) {
      writeFileSync(path, content);
      expect(loadRemoteControlState(home), content).toBeNull();
    }
  });
});
