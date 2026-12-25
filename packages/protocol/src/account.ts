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
 *   GET    /v1/devices               → DeviceList
 *   DELETE /v1/devices/:id           → 204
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
  /** What to draw it as. A newer service may know kinds this build does
   *  not. */
  kind: ComputerKind;
  /** Which color to draw it in: 0, 1, 2 …, the lowest number no other
   *  computer of the account had when this one was listed. The apps pick
   *  the colors, and start over when they run out. */
  color: number;
  /** ISO 8601. */
  createdAt: string;
}

/** The shape of a computer, as reported by itself. */
export const COMPUTER_KINDS = [
  "laptop",
  /** A screen with the computer in it: iMac. */
  "all-in-one",
  /** A small box: Mac mini, Mac Studio. */
  "mini",
  /** A tower: Mac Pro. */
  "desktop",
  /** A server or a virtual machine, and anything not recognized. */
  "server",
] as const;

export type ComputerKind = (typeof COMPUTER_KINDS)[number];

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
  kind: ComputerKind;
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

/**
 * A place the account is signed in: one session of an app. Better Auth
 * has routes for these too, but they refuse a session older than a day
 * and hand every session's token to whoever asks.
 */
export interface Device {
  /** The session's id; not a secret. */
  id: string;
  /** What the device called itself when it signed in; null if it was not
   *  a Thinkite app. */
  name: string | null;
  platform: DevicePlatform | null;
  /** When it signed in, ISO 8601. */
  createdAt: string;
  /** The device that is asking. */
  current: boolean;
}

export interface DeviceList {
  /** Most recent sign-in first. */
  devices: Device[];
}

export type DevicePlatform = "macOS" | "iOS" | "Android";

/** Longest device name the user agent carries, in characters. */
const DEVICE_NAME_MAX = 64;

/**
 * The `User-Agent` an app sends the service. The one sent at sign-in is
 * kept with the session, and is where a device's name in the list comes
 * from. The name is percent-encoded: header values are not Unicode.
 */
export function thinkiteUserAgent(app: {
  version: string;
  platform: DevicePlatform;
  deviceName: string;
}): string {
  const name = Array.from(app.deviceName).slice(0, DEVICE_NAME_MAX).join("");
  return `Thinkite/${app.version} (${app.platform}; ${encodeURIComponent(name)})`;
}

/** The device named by a user agent `thinkiteUserAgent` made. */
export function deviceFromUserAgent(
  userAgent: string | null,
): Pick<Device, "name" | "platform"> {
  const match = /^Thinkite\/\S+ \((macOS|iOS|Android); (\S+)\)$/.exec(
    userAgent ?? "",
  );
  if (!match) return { name: null, platform: null };
  try {
    return {
      name: decodeURIComponent(match[2] as string),
      platform: match[1] as DevicePlatform,
    };
  } catch {
    return { name: null, platform: null };
  }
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
