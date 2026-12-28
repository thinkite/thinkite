import { useQuery } from "@tanstack/react-query";
import { account, useAccount } from "@/lib/account-instance";

/** A notification may not arrive. */
const LOOK_EVERY_MS = 30_000;

/** Where the account is signed in, and with it who wants to join. */
export function useDevices() {
  const user = useAccount((s) => s.user?.id);
  return useQuery({
    queryKey: ["account", "devices", user],
    queryFn: async () => {
      await account.resume();
      return account.devices();
    },
    enabled: user !== undefined,
    staleTime: 0,
    refetchInterval: LOOK_EVERY_MS,
  });
}
