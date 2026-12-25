import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  CONNECT_CREDENTIAL_ALG,
  CONNECT_CREDENTIAL_TYP,
  type ConnectCredentialClaims,
  type IssuedCredential,
} from "@thinkite/protocol";

/** How long a connect credential lasts. A device that stays connected
 *  fetches a new one before this runs out. */
export const CREDENTIAL_TTL_SECONDS = 600;

/**
 * Signs connect credentials with the service's own Ed25519 key. This key
 * is the root of "who may run commands on a user's computer": hosts ship
 * its public half and admit whatever it signs.
 */
export interface CredentialSigner {
  /** The public half, base64url of the raw 32 bytes: what a host is
   *  configured to trust. */
  publicKey: string;
  mint(
    claims: Pick<ConnectCredentialClaims, "sub" | "client" | "host">,
    nowMs?: number,
  ): IssuedCredential;
}

// PKCS#8 wrapping of a raw Ed25519 seed (RFC 8410): this prefix, then the
// 32 seed bytes.
const PKCS8_ED25519_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** `seed` is the 32-byte Ed25519 seed, base64url. */
export function createSigner(
  seed: string,
  ttlSeconds: number = CREDENTIAL_TTL_SECONDS,
): CredentialSigner {
  const raw = Buffer.from(seed, "base64url");
  if (raw.length !== 32) {
    throw new Error(
      `the signing key must be a 32-byte Ed25519 seed, got ${raw.length} bytes`,
    );
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as {
    x?: string;
  };
  if (!jwk.x) throw new Error("ed25519 public key missing JWK 'x' field");
  const header = b64({
    alg: CONNECT_CREDENTIAL_ALG,
    typ: CONNECT_CREDENTIAL_TYP,
  });

  return {
    publicKey: jwk.x,
    mint(claims, nowMs = Date.now()) {
      const iat = Math.floor(nowMs / 1000);
      const exp = iat + ttlSeconds;
      const payload: ConnectCredentialClaims = {
        sub: claims.sub,
        client: claims.client,
        host: claims.host,
        iat,
        exp,
      };
      const signed = `${header}.${b64(payload)}`;
      const signature = sign(null, Buffer.from(signed), privateKey);
      return {
        credential: `${signed}.${signature.toString("base64url")}`,
        expiresAt: exp,
      };
    },
  };
}
