/**
 * The account service's HTTP API, as its clients see it.
 *
 * Sign-in itself is Better Auth's (`/api/auth/*`). These are the routes
 * Thinkite adds on top, all under `/v1` and all requiring a signed-in
 * session:
 *
 *   GET    /v1/computers             → ComputerList
 *   PUT    /v1/computers/:publicKey  → Computer        (RegisterComputerRequest)
 *   DELETE /v1/computers/:publicKey  → 204
 *   POST   /v1/credentials           → IssuedCredential (IssueCredentialRequest)
 *
 * A failure is an `AccountApiError` with a 4xx status.
 */

/**
 * A computer an account can reach. The entry exists exactly while remote
 * control is switched on for this account on that computer: the computer
 * creates it when the switch goes on and deletes it when it goes off. It
 * says nothing about whether the computer is reachable right now.
 */
export interface Computer {
  /** The computer's iroh public key, base64url of the raw 32 bytes. */
  publicKey: string;
  /** What the computer called itself when it registered. */
  name: string;
  /** ISO 8601. */
  createdAt: string;
}

export interface ComputerList {
  computers: Computer[];
}

/**
 * Sent by the computer itself. `signature` proves it holds the private
 * key behind `:publicKey`: the Ed25519 signature, base64url, over
 * `computerRegistrationMessage` for the signed-in account.
 */
export interface RegisterComputerRequest {
  name: string;
  /** When the proof was signed, in seconds since the epoch. */
  issuedAt: number;
  signature: string;
}

export interface IssueCredentialRequest {
  /** The computer to connect to. Must be in the account's list. */
  host: string;
  /** The asking device's own iroh public key, same encoding. */
  client: string;
}

export interface IssuedCredential {
  /** A connect credential, to present in `hello`. */
  credential: string;
  /** When it expires, in seconds since the epoch. */
  expiresAt: number;
}

export type AccountApiErrorCode =
  /** No valid session. */
  | "unauthenticated"
  /** The request body or a key in the path is not what the route takes. */
  | "invalid_request"
  /** The registration proof does not verify, or is too old. */
  | "invalid_proof"
  /** The account already lists as many computers as it may. */
  | "too_many_computers"
  /** The computer is not in the account's list. */
  | "unknown_computer";

export interface AccountApiError {
  error: AccountApiErrorCode;
}

/** How far `issuedAt` of a registration proof may be from the service's
 *  clock, either way. */
export const COMPUTER_REGISTRATION_MAX_AGE_SECONDS = 300;

/**
 * The exact bytes (as UTF-8) a computer signs to register itself. Naming
 * the account keeps a proof made for one account from registering the
 * computer under another.
 */
export function computerRegistrationMessage(proof: {
  userId: string;
  publicKey: string;
  issuedAt: number;
}): string {
  return [
    "thinkite-computer-registration-v1",
    proof.userId,
    proof.publicKey,
    String(proof.issuedAt),
  ].join("\n");
}
