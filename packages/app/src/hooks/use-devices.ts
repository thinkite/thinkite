import { useQuery } from "@tanstack/react-query";
import { account, useAccount } from "@/lib/account-instance";

/** Where the account is signed in, its computers included. */
export function useDevices() {
  const user = useAccount((s) => s.user?.id);
  return useQuery({
    queryKey: ["account", "devices", user],
    queryFn: async () => {
      await account.refresh();
      return account.devices();
    },
    enabled: user !== undefined,
    staleTime: 0,
    refetchInterval: 30_000,
  });
}
