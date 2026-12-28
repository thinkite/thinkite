import { useQuery } from "@tanstack/react-query";
import { getClient } from "@/lib/client";
import { useComputerClient } from "@/lib/computer-client-context";

/** The model providers that the computer knows, connected or not. Undefined
 *  until it has said. */
export function useIntegrations() {
  const { connectionStatus } = useComputerClient();
  return useQuery({
    queryKey: ["serverIntegrations"],
    queryFn: () => getClient().listIntegrations(),
    enabled: connectionStatus === "online",
  });
}

/** What the computer has saved of an address of the user's own. */
export function useCustomProvider(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ["serverCustomProvider", id],
    queryFn: () => getClient().customProvider(id),
    enabled,
  });
}
