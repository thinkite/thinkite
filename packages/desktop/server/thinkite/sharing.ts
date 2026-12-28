// The devices of an account share their API keys, and let each other in with
// a code. The server does all of it (packages/server/src/sharing); here is
// only what the app asks it for.

import type { ComputerKind } from "@thinkite/protocol";
import { authorization } from "./events.ts";
import type { ResolveServer } from "./service.ts";

export interface SharingView {
  state:
    | "signedOut"
    /** Another device has to let this one in. */
    | "waiting"
    | "in"
    /** Somebody started over. This one goes on with the keys it has. */
    | "leftBehind";
  accountID: string | null;
  publicKey: string;
  address: string;
  /** To type on another device. */
  code: string | null;
  members: Array<{ publicKey: string; name: string }>;
  waiting: Asking[];
}

/** A device that wants to be let in. */
export interface Asking {
  publicKey: string;
  name: string;
  kind: string;
  /** Another one each time it asks. */
  request: string;
}

export class SharingError extends Error {
  /** What the server calls it, if it is something the user can act on. */
  readonly kind: string | null;
  constructor(kind: string | null, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** The other device takes some seconds to say whether the code was right. */
const APPROVAL_TIMEOUT_MS = 60_000;

export type Sharing = ReturnType<typeof createSharing>;

export function createSharing(
  resolve: ResolveServer,
  fetchImpl: typeof fetch = fetch,
) {
  async function ask<T = SharingView>(
    method: string,
    path = "",
    body?: object,
    timeout = 25_000,
  ): Promise<T> {
    const conn = await resolve();
    const res = await fetchImpl(
      new URL(`/api/experimental/circle${path}`, conn.baseUrl),
      {
        method,
        headers: {
          authorization: authorization(conn),
          "content-type": "application/json",
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeout),
      },
    );
    const answer = (await res.json().catch(() => ({}))) as T & {
      kind?: string;
      message?: string;
    };
    if (!res.ok)
      throw new SharingError(
        answer.kind ?? null,
        answer.message ?? String(res.status),
      );
    return answer;
  }

  return {
    view: () => ask("GET"),
    /** The account service has to know this computer before. */
    signIn: (userID: string, name: string, kind: ComputerKind) =>
      ask("PUT", "", { userID, name, kind }),
    signOut: () => ask("DELETE"),
    /** Looks for changes of the others now. */
    sync: () => ask("POST", "/sync"),
    newCode: () => ask("POST", "/code"),
    approve: (publicKey: string, code: string) =>
      ask<object>("POST", "/approve", { publicKey, code }, APPROVAL_TIMEOUT_MS),
    remove: (publicKey: string) => ask("DELETE", `/member/${publicKey}`),
    startOver: () => ask("POST", "/start-over"),
  };
}
