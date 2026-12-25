import { queryOptions, useQueries } from "@tanstack/react-query";
import type { Computer } from "@thinkite/protocol";
import { account } from "@/lib/account-instance";
import { canReach } from "@/lib/can-reach";
import { loadOrCreateIdentity } from "@/lib/identity";
import { connectIrohWire } from "@/lib/iroh-wire";

const CHECK_EVERY_MS = 30_000;

const reachableQuery = ({ publicKey }: Computer) =>
  queryOptions({
    queryKey: ["reachable", publicKey],
    queryFn: async () => {
      const identity = await loadOrCreateIdentity();
      return canReach({
        credential: async () =>
          (await account.credential(publicKey, identity.publicKeyB64))
            .credential,
        dropCredential: () => account.dropCredential(publicKey),
        dial: (deadlineAt, timeoutMessage) =>
          connectIrohWire(identity, publicKey, deadlineAt, timeoutMessage),
        checkNetwork: account.ping,
      });
    },
    refetchInterval: CHECK_EVERY_MS,
    retry: false,
  });

/**
 * The public keys, of these computers, of those that cannot be reached
 * now, checked every 30 seconds. One that has not been checked yet, or
 * could not be because the phone itself is offline, is not among them.
 *
 * Not for the computer the app is on: its connection already tells.
 */
export function useOfflineComputers(computers: readonly Computer[]): string[] {
  return useQueries({
    queries: computers.map(reachableQuery),
    combine: (results) =>
      computers
        .filter((_, i) => results[i]?.isSuccess && results[i].data === false)
        .map((computer) => computer.publicKey),
  });
}
