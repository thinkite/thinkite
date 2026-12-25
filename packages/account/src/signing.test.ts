import { createPublicKey, randomBytes, verify } from "node:crypto";
import {
  CONNECT_CREDENTIAL_ALG,
  CONNECT_CREDENTIAL_TYP,
} from "@thinkite/protocol";
import { describe, expect, it } from "vite-plus/test";
import { CREDENTIAL_TTL_SECONDS, createSigner } from "./signing.ts";

const seed = () => randomBytes(32).toString("base64url");
const decode = (part: string) =>
  JSON.parse(Buffer.from(part, "base64url").toString());

describe("createSigner", () => {
  it("signs a compact JWS that verifies under its public key", () => {
    const signer = createSigner(seed());
    const now = 1_800_000_000_000;
    const { credential, expiresAt } = signer.mint(
      { sub: "user-1", client: "client-key", host: "host-key" },
      now,
    );

    const [header, payload, signature] = credential.split(".");
    expect(decode(header!)).toEqual({
      alg: CONNECT_CREDENTIAL_ALG,
      typ: CONNECT_CREDENTIAL_TYP,
    });
    expect(decode(payload!)).toEqual({
      sub: "user-1",
      client: "client-key",
      host: "host-key",
      iat: now / 1000,
      exp: now / 1000 + CREDENTIAL_TTL_SECONDS,
    });
    expect(expiresAt).toBe(now / 1000 + CREDENTIAL_TTL_SECONDS);

    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: signer.publicKey },
      format: "jwk",
    });
    expect(
      verify(
        null,
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("derives the same public key from the same seed, a different one otherwise", () => {
    const one = seed();
    expect(createSigner(one).publicKey).toBe(createSigner(one).publicKey);
    expect(createSigner(one).publicKey).not.toBe(
      createSigner(seed()).publicKey,
    );
  });

  it("refuses a seed that is not 32 bytes", () => {
    expect(() => createSigner("")).toThrow(/32-byte/);
    expect(() => createSigner(randomBytes(31).toString("base64url"))).toThrow(
      /32-byte/,
    );
  });
});
