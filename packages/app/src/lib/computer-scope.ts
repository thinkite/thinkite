import { useEffect } from "react";
import { clearNewSessionPick } from "@/hooks/use-model-choice";
import { useAccount } from "./account-instance";
import { resetOcRuntime } from "./oc";
import { clearForwardedPorts } from "./port-forward";
import { queryClient } from "./query-client";
import { THEME_QUERY_KEY } from "./theme-preference";

/**
 * Headless: when the app leaves a computer (for another, or by signing
 * out), forgets everything it read from it. Sessions, folders, models and
 * ports all belong to one computer, and none of them may show while the
 * app is on the next.
 */
export function ComputerScope(): null {
  const publicKey = useAccount((s) => s.selected?.publicKey ?? null);
  useEffect(() => {
    if (publicKey === null) return;
    return () => {
      resetOcRuntime();
      clearNewSessionPick();
      clearForwardedPorts();
      void queryClient.resetQueries({
        predicate: (query) => query.queryKey[0] !== THEME_QUERY_KEY[0],
      });
    };
  }, [publicKey]);
  return null;
}
