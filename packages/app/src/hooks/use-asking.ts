import {
  clearLastNotificationResponse,
  useLastNotificationResponse,
} from "expo-notifications";
import { router, useGlobalSearchParams, useSegments } from "expo-router";
import { useEffect, useRef } from "react";
import { useAccount } from "@/lib/account-instance";

/** Asks about each device that wants to be let in, once each time it does,
 *  and again if the user taps its notification. */
export function useAsking(): void {
  const waiting = useAccount((s) => s.waiting);
  const isSignedIn = useAccount((s) => s.user !== null);
  const isOpen = useSegments().some((part) => part === "let-in");
  const { key } = useGlobalSearchParams<{ key?: string }>();
  const tapped =
    useLastNotificationResponse()?.notification.request.content.data;
  const seen = useRef(new Set<string>());
  useEffect(() => {
    // An app that was closed first has to find out who is signed in.
    if (!isSignedIn || tapped?.kind !== "let-in") return;
    clearLastNotificationResponse();
    const params = { key: String(tapped.key), name: String(tapped.name) };
    if (isOpen) router.setParams(params);
    else router.push({ pathname: "/let-in", params });
  }, [tapped, isSignedIn, isOpen]);
  useEffect(() => {
    if (!isSignedIn) return;
    for (const { publicKey, name, message } of waiting) {
      if (seen.current.has(message)) continue;
      if (isOpen) {
        // After a wrong code it asks again. Others have to wait.
        if (publicKey === key) seen.current.add(message);
        continue;
      }
      seen.current.add(message);
      router.push({ pathname: "/let-in", params: { key: publicKey, name } });
      return;
    }
  }, [waiting, isSignedIn, isOpen, key]);
}
