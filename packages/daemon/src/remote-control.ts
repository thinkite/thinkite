// Remote control: whether the user's other devices reach this computer. The
// server does all of it; here is only what the app asks it for.

import type { RegisterComputerRequest } from "@thinkite/protocol";
import { authorization } from "./opencode/client.ts";
import type { ResolveOpencode } from "./opencode/service.ts";

export interface RemoteControlStatus {
  /** What the account service lists this computer under, and devices dial. */
  publicKey: string;
  /** The account whose devices are let in; null while it is off. */
  ownerID: string | null;
  /** False while it is on: it did not start. */
  listening: boolean;
}

export type RegistrationProof = Pick<
  RegisterComputerRequest,
  "issuedAt" | "signature"
>;

export type RemoteControl = ReturnType<typeof createRemoteControl>;

export function createRemoteControl(
  resolve: ResolveOpencode,
  fetchImpl: typeof fetch = fetch,
) {
  async function ask<T>(
    method: string,
    userID?: string,
    path = "",
  ): Promise<T> {
    const conn = await resolve();
    const res = await fetchImpl(
      new URL(`/api/experimental/remote${path}`, conn.baseUrl),
      {
        method,
        headers: {
          authorization: authorization(conn),
          "content-type": "application/json",
        },
        ...(userID !== undefined && { body: JSON.stringify({ userID }) }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok)
      throw new Error(`remote control: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  return {
    status: () => ask<RemoteControlStatus>("GET"),
    /** Lets in the devices of this account, and nobody else's. */
    enable: (userID: string) => ask<RemoteControlStatus>("PUT", userID),
    /** Everybody is out once this settles. */
    disable: () => ask<RemoteControlStatus>("DELETE"),
    /** Proves to the account service that this computer holds its key. */
    signRegistration: (userID: string) =>
      ask<RegistrationProof>("POST", userID, "/registration"),
  };
}
