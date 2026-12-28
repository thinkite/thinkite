import { Alert } from "react-native";
import type { AccountDevice } from "./account";
import { account, messageOf } from "./account-instance";
import { queryClient } from "./query-client";

/** Asks before a device is signed out. */
export function confirmRemoval(device: AccountDevice, onDone: () => void) {
  const name = device.name ?? "This device";
  Alert.alert(
    "Remove this device?",
    device.isIn
      ? `${name} is signed out and gets no more API keys. It may have kept those it had, so if somebody else has it now, replace them at your providers.`
      : `${name} is signed out of your account and needs a new code to sign in again.`,
    [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => {
          account.removeDevice(device).then(
            () => {
              void queryClient.invalidateQueries({ queryKey: ["account"] });
              onDone();
            },
            (err: unknown) => Alert.alert("Not removed", messageOf(err)),
          );
        },
      },
    ],
  );
}
