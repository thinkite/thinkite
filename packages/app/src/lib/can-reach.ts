import { t } from "@lingui/core/macro";
import {
  CredentialRefusedError,
  helloHandshake,
  IncompatibleProtocolError,
  type WireTransport,
} from "./wire-transport";

/** Shorter than a real connection gets: nobody waits on this one, and a
 *  computer that is up answers in well under a second. */
const TIMEOUT_MS = 5_000;

export interface ReachOptions {
  /** A connect credential for the computer. */
  credential(): Promise<string>;
  /** The computer refused what `credential` gave. */
  dropCredential(): void;
  dial(deadlineAt: number, timeoutMessage: string): Promise<WireTransport>;
  /** Rejects when it is this phone that has no network. */
  checkNetwork(): Promise<void>;
}

/**
 * Whether the app could go to a computer now: connects up to the point
 * where it lets this phone in, then hangs up. A handshake alone is not
 * enough, since a computer signed in to another account answers that too.
 *
 * Rejects when there is no telling: the account service or the network is
 * out of this phone's reach, which says nothing about the computer.
 */
export async function canReach(options: ReachOptions): Promise<boolean> {
  const credential = await options.credential();
  const deadlineAt = Date.now() + TIMEOUT_MS;
  const late = t`the computer did not answer in time`;
  let wire: WireTransport | null = null;
  try {
    wire = await options.dial(deadlineAt, late);
    await helloHandshake(wire, credential, deadlineAt, late);
    return true;
  } catch (err) {
    // It is there; going to it shows which side to update.
    if (err instanceof IncompatibleProtocolError) return true;
    if (err instanceof CredentialRefusedError) {
      options.dropCredential();
      return false;
    }
  } finally {
    wire?.close();
  }
  await options.checkNetwork();
  return false;
}
