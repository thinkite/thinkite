import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Endpoint, EndpointAddr } from "@number0/iroh";
import type { IssuedCredential } from "@thinkite/protocol";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "vite-plus/test";
import { signComputerRegistration } from "../../daemon/src/computer-registration.ts";
import {
  type Identity,
  loadOrCreateIdentity,
  publicKeyFromB64,
} from "../../daemon/src/identity.ts";
import { IrohPeerServer } from "../../daemon/src/iroh-peer-server.ts";
import {
  createRemoteControl,
  type RemoteControlHandle,
} from "../../daemon/src/remote-control.ts";
import { hello } from "../../daemon/src/testing/account.ts";
import { createSigner } from "./signing.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

/**
 * The service and the daemon together, nothing stubbed between them: a
 * real sign-in, a computer that lists itself with its real host identity,
 * a credential issued over HTTP, and a real iroh handshake (`minimal`
 * preset, offline) into a host that trusts only this service's key.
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

describe.skipIf(!TEST_DATABASE_URL)("account service + daemon", () => {
  let service: TestService;
  beforeAll(async () => {
    service = await makeTestService();
  });
  afterAll(() => service?.close());

  /** A computer running the daemon's remote control, trusting the
   *  service under test. */
  function makeHost(): { identity: Identity; rc: RemoteControlHandle } {
    const home = mkdtempSync(join(tmpdir(), "account-e2e-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const identity = loadOrCreateIdentity(home);
    const rc = createRemoteControl({
      home,
      canVerify: true,
      createServer: (ownerId) =>
        new IrohPeerServer({
          identity,
          ownerId,
          serviceKeys: [publicKeyFromB64(service.signer.publicKey)],
          preset: "minimal",
          admissionWaitMs: 200,
        }),
    });
    cleanups.push(() => rc.shutdown());
    return { identity, rc };
  }

  async function makeDevice() {
    const b = Endpoint.builder();
    b.applyMinimal();
    b.secretKey(Array.from(randomBytes(32)));
    const ep = await b.bind();
    cleanups.push(() => ep.close());
    const publicKey = Buffer.from(Uint8Array.from(ep.id().toBytes())).toString(
      "base64url",
    );
    return { ep, publicKey };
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

  /** What the desktop does when the user switches remote control on. */
  async function switchOn(
    host: ReturnType<typeof makeHost>,
    account: { token: string; userId: string },
  ) {
    const res = await service.request(
      `/v1/computers/${host.identity.publicKeyB64}`,
      {
        method: "PUT",
        token: account.token,
        body: {
          name: "Test Mac",
          kind: "laptop",
          ...signComputerRegistration(host.identity, account.userId),
        },
      },
    );
    expect(res.status).toBe(200);
    await host.rc.enable(account.userId);
  }

  const askCredential = (token: string, host: string, client: string) =>
    service.request("/v1/credentials", { token, body: { host, client } });

  it("a signed-in device reaches the account's computer", async () => {
    const account = await service.signIn("owner@e2e.example");
    const host = makeHost();
    await switchOn(host, account);

    const phone = await makeDevice();
    const res = await askCredential(
      account.token,
      host.identity.publicKeyB64,
      phone.publicKey,
    );
    expect(res.status).toBe(200);
    const { credential } = (await res.json()) as IssuedCredential;

    const { reply } = await hello(phone.ep, dialAddr(host.rc), credential);
    expect(reply.type).toBe("server_info");
  });

  it("a credential is useless from any other device", async () => {
    const account = await service.signIn("copied@e2e.example");
    const host = makeHost();
    await switchOn(host, account);

    const phone = await makeDevice();
    const thief = await makeDevice();
    const res = await askCredential(
      account.token,
      host.identity.publicKeyB64,
      phone.publicKey,
    );
    const { credential } = (await res.json()) as IssuedCredential;

    const { reply } = await hello(thief.ep, dialAddr(host.rc), credential);
    expect(reply).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "wrong_client",
    });
  });

  it("another account gets no credential for the computer", async () => {
    const owner = await service.signIn("mine@e2e.example");
    const other = await service.signIn("not-mine@e2e.example");
    const host = makeHost();
    await switchOn(host, owner);

    const phone = await makeDevice();
    const res = await askCredential(
      other.token,
      host.identity.publicKeyB64,
      phone.publicKey,
    );
    expect(res.status).toBe(404);
  });

  it("an account the computer was once listed under is refused by the host", async () => {
    // Two accounts have listed the same computer (one of them used it
    // earlier); it is signed in to `current` now. The service issues
    // `earlier` a credential, because the entry exists. The host is what
    // refuses it.
    const earlier = await service.signIn("earlier@e2e.example");
    const current = await service.signIn("current@e2e.example");
    const host = makeHost();
    await switchOn(host, earlier);
    await switchOn(host, current);
    expect(host.rc.status().ownerId).toBe(current.userId);

    const phone = await makeDevice();
    const res = await askCredential(
      earlier.token,
      host.identity.publicKeyB64,
      phone.publicKey,
    );
    expect(res.status).toBe(200);
    const { credential } = (await res.json()) as IssuedCredential;

    const { reply } = await hello(phone.ep, dialAddr(host.rc), credential);
    expect(reply).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "wrong_owner",
    });
  });

  it("removing the computer from the phone cuts off new credentials", async () => {
    const account = await service.signIn("remover@e2e.example");
    const host = makeHost();
    await switchOn(host, account);
    const phone = await makeDevice();
    const key = host.identity.publicKeyB64;

    expect(
      (await askCredential(account.token, key, phone.publicKey)).status,
    ).toBe(200);
    const removed = await service.request(`/v1/computers/${key}`, {
      method: "DELETE",
      token: account.token,
    });
    expect(removed.status).toBe(204);
    expect(
      (await askCredential(account.token, key, phone.publicKey)).status,
    ).toBe(404);
  });

  it("a host that trusts a different service key refuses the credential", async () => {
    const account = await service.signIn("wrong-root@e2e.example");
    const host = makeHost();
    await switchOn(host, account);
    const phone = await makeDevice();
    const res = await askCredential(
      account.token,
      host.identity.publicKeyB64,
      phone.publicKey,
    );
    const { credential } = (await res.json()) as IssuedCredential;

    // Same identity and owner, but built to trust some other service.
    await host.rc.shutdown();
    const stranger = new IrohPeerServer({
      identity: host.identity,
      ownerId: account.userId,
      serviceKeys: [
        publicKeyFromB64(
          createSigner(randomBytes(32).toString("base64url")).publicKey,
        ),
      ],
      preset: "minimal",
    });
    await stranger.start();
    cleanups.push(() => stranger.stop());
    const addr = stranger.endpointAddr();
    const direct = addr.directAddresses();
    const dial = new EndpointAddr(addr.id(), null, [
      ...direct,
      ...direct.map((a) => `127.0.0.1${a.slice(a.lastIndexOf(":"))}`),
    ]);

    const { reply } = await hello(phone.ep, dial, credential);
    expect(reply).toMatchObject({
      type: "error",
      code: "unauthenticated",
      reason: "bad_signature",
    });
  });
});
