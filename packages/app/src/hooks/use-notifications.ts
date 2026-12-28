import * as Notifications from "expo-notifications";
import { useEffect } from "react";
import { Platform } from "react-native";
import { account, useAccount } from "@/lib/account-instance";
import { queryClient } from "@/lib/query-client";

// What arrives while the app is open is shown by the app itself.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: false,
    shouldShowList: false,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

/** Apple gives an address also to an app that may not show anything: then
 *  notifications only arrive while it is open. */
async function register(): Promise<void> {
  await Notifications.requestPermissionsAsync();
  const { data } = await Notifications.getDevicePushTokenAsync();
  await account.setPushAddress(data as string);
}

/**
 * Mounted once, in the root layout: while the user is signed in, the account
 * service tells this phone when a device wants to be let in. Where a tap on
 * the notification leads is in use-asking.ts.
 */
export function useNotifications(): void {
  const userId = useAccount((s) => s.user?.id);
  useEffect(() => {
    // Android needs Google's service for it.
    if (userId === undefined || Platform.OS !== "ios") return;
    register().catch((err: unknown) =>
      console.warn("[notifications] none for this phone:", err),
    );
  }, [userId]);
  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener(() => {
      account.checkWaiting().catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ["account", "devices"] });
    });
    return () => sub.remove();
  }, []);
}
