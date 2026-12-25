import { sign } from "node:crypto";
import {
  computerRegistrationMessage,
  type RegisterComputerRequest,
} from "@thinkite/protocol";
import type { Identity } from "./identity.ts";

/**
 * The proof this computer sends the account service to be listed under
 * an account: a signature by its host identity over the account, its own
 * public key and the time. The service checks it against the public key
 * being listed, so only the computer itself can add itself.
 */
export function signComputerRegistration(
  identity: Identity,
  userId: string,
  nowMs: number = Date.now(),
): Pick<RegisterComputerRequest, "issuedAt" | "signature"> {
  const issuedAt = Math.floor(nowMs / 1000);
  const message = computerRegistrationMessage({
    userId,
    publicKey: identity.publicKeyB64,
    issuedAt,
  });
  return {
    issuedAt,
    signature: sign(null, Buffer.from(message), identity.privateKey).toString(
      "base64url",
    ),
  };
}
