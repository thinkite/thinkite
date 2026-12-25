import { queryOptions, useQueries } from "@tanstack/react-query";
import type { Computer } from "@thinkite/protocol";
import { account } from "@/lib/account-instance";
import { canReach } from "@/lib/can-reach";
import { loadOrCreateIdentity } from "@/lib/identity";
import { connectIrohWire } from "@/lib/iroh-wire";

const RECHECK_MS = 15_000;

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
        checkNetwork: account.refresh,
      });
    },
    // Only good news keeps: a computer that was asleep can be up by the
    // next look.
    staleTime: (query) => (query.state.data === true ? 30_000 : 0),
    refetchInterval: (query) =>
      query.state.data === true ? false : RECHECK_MS,
    retry: false,
  });

/**
 * The public keys, of these computers, of those that cannot be reached
 * now. Checked each time `watching` turns true, and while it stays true
 * for those not reached. One that has not been checked yet, or could not
 * be because the phone itself is offline, is not among them.
 *
 * Not for the computer the app is on: its connection already tells.
 */
export function useOfflineComputers(
  computers: readonly Computer[],
  watching = true,
): string[] {
  return useQueries({
    queries: computers.map((computer) => ({
      ...reachableQuery(computer),
      enabled: watching,
    })),
    combine: (results) =>
      computers
        .filter((_, i) => results[i]?.isSuccess && results[i].data === false)
        .map((computer) => computer.publicKey),
  });
}
