import * as Notifications from "expo-notifications";
import { router, useSegments } from "expo-router";
import { useEffect } from "react";
import { Platform } from "react-native";
import { account, useAccount } from "@/lib/account-instance";
import { queryClient } from "@/lib/query-client";

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/** Apple gives an address also to an app that may not show anything, so a
 *  "no" can be taken back later in the phone's settings. */
async function register(): Promise<void> {
  await Notifications.requestPermissionsAsync();
  const { data } = await Notifications.getDevicePushTokenAsync();
  await account.setPushAddress(data as string);
}

/**
 * Mounted once, inside the routes: once the app is `ready` for the signed-in
 * user, the account service tells this phone when somebody signs in to the account. A tap on
 * that leads to the list of devices.
 */
export function useNotifications(ready: boolean): void {
  const userId = useAccount((s) => s.user?.id);
  const isOpen = useSegments().some((part) => part === "settings");
  const tapped =
    Notifications.useLastNotificationResponse()?.notification.request.content
      .data?.kind;
  useEffect(() => {
    // Android needs Google's service for it.
    if (!ready || userId === undefined || Platform.OS !== "ios") return;
    register().catch((err: unknown) =>
      console.warn("[notifications] none for this phone:", err),
    );
  }, [ready, userId]);
  useEffect(() => {
    // An app that was closed first has to find out who is signed in.
    if (!ready || tapped !== "sign-in") return;
    Notifications.clearLastNotificationResponse();
    void queryClient.invalidateQueries({ queryKey: ["account", "devices"] });
    if (!isOpen) router.push("/settings");
  }, [ready, tapped, isOpen]);
}
