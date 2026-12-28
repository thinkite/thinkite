import { useEffect } from "react";
import { useAccount } from "@/lib/account-instance";
import { askAboutNew } from "@/lib/ask-to-let-in";

/** Asks about each device that wants to join the account. */
export function useAsking(): void {
  const waiting = useAccount((s) => s.waiting);
  const isSignedIn = useAccount((s) => s.user !== null);
  useEffect(() => {
    if (isSignedIn && waiting.length > 0) askAboutNew();
  }, [waiting, isSignedIn]);
}
