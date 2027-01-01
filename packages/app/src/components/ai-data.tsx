import { useLingui } from "@lingui/react/macro";
import { Text, View } from "react-native";

/** What of the user's goes to the provider of the model. Says the same as
 *  the privacy policy (packages/website/src/pages/privacy.astro). */
export function AiData() {
  const { t } = useLingui();
  return (
    <View className="gap-6">
      <Item title={t`What is sent`}>
        {t`Your messages and images, and the code and files the agent reads while it works.`}
      </Item>
      <Item title={t`Who gets it`}>
        {t`The model provider you choose for a chat, such as Anthropic, OpenAI, or Google. Your computer sends it directly, and the provider's own terms apply.`}
      </Item>
      <Item title={t`Thinkite can't see it`}>
        {t`We never see your chats, your code, or your API keys.`}
      </Item>
    </View>
  );
}

function Item({ title, children }: { title: string; children: string }) {
  return (
    <View>
      <Text className="text-lg font-semibold text-black dark:text-white">
        {title}
      </Text>
      <Text className="mt-0.5 text-base text-gray-500 dark:text-gray-400">
        {children}
      </Text>
    </View>
  );
}
