import { Alert } from "react-native";
import { account, messageOf } from "./account-instance";
import { queryClient } from "./query-client";

/** Asks before a device is signed out. The id of a computer is its key. */
export function confirmRemoval(
  { id, name }: { id: string; name: string | null },
  onDone: () => void,
) {
  Alert.alert(
    `Remove ${name ?? "this device"}?`,
    "It will be signed out of your account. To use it again, sign in there.",
    [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => {
          account.remove(id).then(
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
