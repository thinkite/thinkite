import { useLingui } from "@lingui/react/macro";
import * as WebBrowser from "expo-web-browser";
import { Pressable, Text } from "react-native";

export function openPrivacyPolicy(): void {
  void WebBrowser.openBrowserAsync("https://thinkite.dev/privacy");
}

export function PrivacyLink() {
  const { t } = useLingui();
  return (
    <Pressable
      className="self-center"
      accessibilityRole="link"
      hitSlop={8}
      onPress={openPrivacyPolicy}
    >
      <Text className="text-sm text-gray-900 underline dark:text-gray-200">
        {t`Privacy policy`}
      </Text>
    </Pressable>
  );
}
