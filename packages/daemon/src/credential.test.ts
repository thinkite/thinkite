import { describe, expect, it } from "vite-plus/test";
import {
  CREDENTIAL_CLOCK_SKEW_MS,
  type CredentialExpectation,
  verifyConnectCredential,
} from "./credential.ts";
import { makeAccountService } from "./testing/account.ts";

const service = makeAccountService();
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const nowS = NOW / 1000;

const HOST = "host-key";
const CLIENT = "client-key";
const OWNER = "user-1";

const expectation = (
  over: Partial<CredentialExpectation> = {},
): CredentialExpectation => ({
  serviceKeys: [service.publicKey],
  ownerId: OWNER,
  hostPublicKey: HOST,
  clientPublicKey: CLIENT,
  now: NOW,
  ...over,
});

const claims = { sub: OWNER, client: CLIENT, host: HOST };
const mint = (over: Record<string, unknown> = {}) =>
  service.mint({ ...claims, iat: nowS - 5, exp: nowS + 600, ...over });

const reasonOf = (credential: string | undefined, over = {}) => {
  const verdict = verifyConnectCredential(credential, expectation(over));
  return verdict.ok ? "ok" : verdict.reason;
};

describe("verifyConnectCredential", () => {
  it("accepts a credential for this host, device and owner", () => {
    const verdict = verifyConnectCredential(mint(), expectation());
    expect(verdict).toEqual({
      ok: true,
      claims: { ...claims, iat: nowS - 5, exp: nowS + 600 },
      expiresAtMs: (nowS + 600) * 1000 + CREDENTIAL_CLOCK_SKEW_MS,
    });
  });

  it("refuses a missing credential", () => {
    expect(reasonOf(undefined)).toBe("no_credential");
    expect(reasonOf("")).toBe("no_credential");
  });

  it("refuses anything that is not a connect credential", () => {
    const [header, payload, signature] = mint().split(".");
    for (const credential of [
      "garbage",
      `${header}.${payload}`,
      `${header}.${payload}.${signature}.extra`,
      `!!!.${payload}.${signature}`,
      // Signed by the service, but another kind of token.
      service.mint(claims, { alg: "EdDSA", typ: "JWT" }),
      service.mint(claims, { alg: "none", typ: "thinkite-connect+jwt" }),
      // Claims missing or mistyped.
      service.mint({ ...claims, sub: "" }),
      service.mint({ ...claims, exp: "soon" as unknown as number }),
      service.mint({ sub: OWNER, client: CLIENT } as typeof claims),
      mint({ pad: "x".repeat(4096) }),
    ]) {
      expect(reasonOf(credential), credential.slice(0, 40)).toBe("malformed");
    }
  });

  it("refuses a credential the trusted service did not sign", () => {
    const stranger = makeAccountService();
    expect(reasonOf(stranger.mint(claims))).toBe("bad_signature");
    expect(reasonOf(mint(), { serviceKeys: [] })).toBe("bad_signature");
  });

  it("refuses claims changed after signing", () => {
    const [header, , signature] = mint().split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...claims, sub: "user-2", iat: nowS, exp: nowS + 600 }),
    ).toString("base64url");
    expect(
      reasonOf(`${header}.${forged}.${signature}`, { ownerId: "user-2" }),
    ).toBe("bad_signature");
  });

  it("accepts either key while the service rotates", () => {
    const next = makeAccountService();
    const serviceKeys = [service.publicKey, next.publicKey];
    expect(reasonOf(mint(), { serviceKeys })).toBe("ok");
    expect(
      reasonOf(next.mint({ ...claims, iat: nowS, exp: nowS + 600 }), {
        serviceKeys,
      }),
    ).toBe("ok");
  });

  it("refuses a credential for another host, device or account", () => {
    expect(reasonOf(mint({ host: "other-host" }))).toBe("wrong_host");
    expect(reasonOf(mint({ client: "other-device" }))).toBe("wrong_client");
    expect(reasonOf(mint({ sub: "user-2" }))).toBe("wrong_owner");
  });

  it("reports the wrong owner even when the credential has also expired", () => {
    expect(reasonOf(mint({ sub: "user-2", exp: nowS - 3600 }))).toBe(
      "wrong_owner",
    );
  });

  it("refuses a credential outside its validity window", () => {
    expect(reasonOf(mint({ exp: nowS - 3600 }))).toBe("expired");
    expect(reasonOf(mint({ iat: nowS + 3600, exp: nowS + 4200 }))).toBe(
      "not_yet_valid",
    );
  });

  it("tolerates clock drift up to the skew, on both ends of the window", () => {
    const skewS = CREDENTIAL_CLOCK_SKEW_MS / 1000;
    expect(reasonOf(mint({ exp: nowS - skewS + 1 }))).toBe("ok");
    expect(reasonOf(mint({ exp: nowS - skewS }))).toBe("expired");
    expect(reasonOf(mint({ iat: nowS + skewS }))).toBe("ok");
    expect(reasonOf(mint({ iat: nowS + skewS + 1 }))).toBe("not_yet_valid");
    // No tolerance: expiry is exact.
    expect(reasonOf(mint({ exp: nowS }), { clockSkewMs: 0 })).toBe("expired");
    expect(reasonOf(mint({ exp: nowS + 1 }), { clockSkewMs: 0 })).toBe("ok");
  });
});
