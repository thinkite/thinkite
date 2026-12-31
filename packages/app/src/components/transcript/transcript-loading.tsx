import { useLingui } from "@lingui/react/macro";
import { ActivityIndicator, Text, View } from "react-native";
import { useComputerClient } from "@/lib/computer-client-context";

/**
 * In place of a chat until its messages are there. Without a connection they
 * do not come, and the read goes on by itself once there is one. A spinner
 * would say nothing about that, so this tells the two apart.
 */
export function TranscriptLoading() {
  const { t } = useLingui();
  const { connectionStatus } = useComputerClient();

  if (connectionStatus === "online") {
    return (
      <View className="flex-1 items-center justify-center">
        <ActivityIndicator />
      </View>
    );
  }

  return (
    <View className="flex-1 items-center justify-center px-6">
      <Text className="text-center text-base font-medium text-gray-500 dark:text-gray-400">
        {t`Offline`}
      </Text>
      <Text className="mt-2 text-center text-xs text-gray-400 dark:text-gray-500">
        {t`Reconnect to load this conversation.`}
      </Text>
    </View>
  );
}
