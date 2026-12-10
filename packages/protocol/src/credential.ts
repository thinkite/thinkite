/**
 * The connect credential: what lets a signed-in device into a host.
 *
 * A host admits no device by its key alone. The device asks the account
 * service for a credential naming itself and the host it wants, and
 * presents it in `hello`. The host checks it offline against the
 * service's public key — no call to the service per connection.
 *
 * On the wire it is a compact JWS (RFC 7515), `header.payload.signature`
 * in base64url, signed with the service's Ed25519 key:
 *
 *   header   {"alg":"EdDSA","typ":"thinkite-connect+jwt"}
 *   payload  ConnectCredentialClaims
 *
 * It is short-lived: a device that stays connected presents a fresh one
 * (`renew_credential`) before the old one runs out, and a host drops a
 * device whose credential has expired.
 */

/** JWS `typ` of a connect credential. Checked by the host so no other
 *  token the service signs can pass for one. */
export const CONNECT_CREDENTIAL_TYP = "thinkite-connect+jwt";

/** JWS `alg` of a connect credential — Ed25519. */
export const CONNECT_CREDENTIAL_ALG = "EdDSA";

export interface ConnectCredentialClaims {
  /** The account the credential was issued to. The host admits it only
   *  while this is the account signed in on the host. */
  sub: string;
  /** The connecting device's iroh public key, base64url of the raw 32
   *  bytes. Must equal the key the QUIC handshake proved, so a copied
   *  credential is useless from any other device. */
  client: string;
  /** The host's public key, same encoding. A credential for one host is
   *  refused by every other. */
  host: string;
  /** Issued at, in seconds since the epoch. */
  iat: number;
  /** Expires at, in seconds since the epoch. */
  exp: number;
}

/**
 * Why a host refused a credential. Travels in the `error` frame on the
 * RPC stream and, as UTF-8, in the reason of the QUIC close.
 *
 *   - `no_credential`  — none presented (an RPC `hello` without one, or
 *     a tunnel connection from a device with no admitted RPC session).
 *   - `malformed`      — not a connect credential at all.
 *   - `bad_signature`  — not signed by a service key this host trusts.
 *   - `wrong_host`     — issued for another host.
 *   - `wrong_client`   — issued to another device key.
 *   - `wrong_owner`    — issued to an account other than the one signed
 *     in on the host.
 *   - `not_yet_valid` / `expired` — outside its validity window by the
 *     host's clock. Fetching a fresh credential and retrying fixes an
 *     honest expiry; a host whose clock is wrong refuses every time.
 */
export type CredentialRejectReason =
  | "no_credential"
  | "malformed"
  | "bad_signature"
  | "wrong_host"
  | "wrong_client"
  | "wrong_owner"
  | "not_yet_valid"
  | "expired";

/** QUIC application close code a host uses when it refuses or drops a
 *  connection over its credential; the close reason is the
 *  `CredentialRejectReason`. */
export const IROH_CLOSE_UNAUTHENTICATED = 1;
