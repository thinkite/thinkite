// Checking a connect credential (protocol/credential.ts): the account
// service signed it, it names this host, the device that presented it and
// the account signed in here, and it is inside its validity window.
// Everything is checked offline — the host never calls the service to
// admit a connection.

import { type KeyObject, verify } from "node:crypto";
import {
  CONNECT_CREDENTIAL_ALG,
  CONNECT_CREDENTIAL_TYP,
  type ConnectCredentialClaims,
  type CredentialRejectReason,
} from "@thinkite/protocol";
import * as v from "valibot";

/**
 * How far the host's clock may disagree with the service's before a
 * credential counts as expired or not yet valid. Credentials live for
 * minutes, so a host clock that is off by more than this refuses
 * everything; the tolerance keeps ordinary drift from doing that.
 */
export const CREDENTIAL_CLOCK_SKEW_MS = 120_000;

/** Longest credential the host will look at. A real one is under 400
 *  characters; the cap bounds what an unauthenticated peer makes us parse. */
const MAX_CREDENTIAL_CHARS = 2048;

const headerSchema = v.object({
  alg: v.literal(CONNECT_CREDENTIAL_ALG),
  typ: v.literal(CONNECT_CREDENTIAL_TYP),
});

const claimsSchema = v.object({
  sub: v.pipe(v.string(), v.minLength(1)),
  client: v.string(),
  host: v.string(),
  iat: v.pipe(v.number(), v.finite()),
  exp: v.pipe(v.number(), v.finite()),
});

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
true satisfies Same<
  v.InferOutput<typeof claimsSchema>,
  ConnectCredentialClaims
>;

export interface CredentialExpectation {
  /** Account service public keys this host trusts. More than one only
   *  while the service rotates its signing key. */
  serviceKeys: readonly KeyObject[];
  /** The account signed in on this host. */
  ownerId: string;
  /** This host's public key, base64url. */
  hostPublicKey: string;
  /** The key the connecting device proved in the QUIC handshake. */
  clientPublicKey: string;
  /** Host clock, in milliseconds. */
  now: number;
  clockSkewMs?: number;
}

export type CredentialVerdict =
  | {
      ok: true;
      claims: ConnectCredentialClaims;
      /** When the host stops honoring it: `exp` plus the clock tolerance. */
      expiresAtMs: number;
    }
  | { ok: false; reason: CredentialRejectReason };

const refuse = (reason: CredentialRejectReason): CredentialVerdict => ({
  ok: false,
  reason,
});

function decodeJson(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

export function verifyConnectCredential(
  credential: string | undefined,
  expect: CredentialExpectation,
): CredentialVerdict {
  if (credential === undefined || credential === "")
    return refuse("no_credential");
  if (credential.length > MAX_CREDENTIAL_CHARS) return refuse("malformed");

  const parts = credential.split(".");
  if (parts.length !== 3) return refuse("malformed");
  const [header, payload, signature] = parts as [string, string, string];

  let claims: ConnectCredentialClaims;
  try {
    v.parse(headerSchema, decodeJson(header));
    claims = v.parse(claimsSchema, decodeJson(payload));
  } catch {
    return refuse("malformed");
  }

  // Nothing in the claims is believed until the signature holds.
  const signed = Buffer.from(`${header}.${payload}`, "ascii");
  const sig = Buffer.from(signature, "base64url");
  const trusted = expect.serviceKeys.some((key) => {
    try {
      return verify(null, signed, key, sig);
    } catch {
      return false;
    }
  });
  if (!trusted) return refuse("bad_signature");

  if (claims.host !== expect.hostPublicKey) return refuse("wrong_host");
  if (claims.client !== expect.clientPublicKey) return refuse("wrong_client");
  // Owner before expiry: a fresh credential would not help a device of
  // another account, so it should not be told to fetch one.
  if (claims.sub !== expect.ownerId) return refuse("wrong_owner");

  const skew = expect.clockSkewMs ?? CREDENTIAL_CLOCK_SKEW_MS;
  if (claims.iat * 1000 > expect.now + skew) return refuse("not_yet_valid");
  const expiresAtMs = claims.exp * 1000 + skew;
  if (expect.now >= expiresAtMs) return refuse("expired");

  return { ok: true, claims, expiresAtMs };
}
