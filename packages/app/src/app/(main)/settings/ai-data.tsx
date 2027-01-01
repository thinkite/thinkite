import { useLingui } from "@lingui/react/macro";
import { Stack } from "expo-router";
import { Alert, ScrollView, View } from "react-native";
import { AiData } from "@/components/ai-data";
import { CtaButton } from "@/components/cta-button";
import { withdrawFromAi } from "@/lib/ai-consent";

/** `/settings/ai-data`: what the user agreed to after signing in, and the way
 *  to take that back, which leads to where they are asked (`/ai-consent`). */
export default function AiDataScreen() {
  const { t } = useLingui();

  const onWithdraw = () =>
    Alert.alert(
      t`Withdraw consent?`,
      t`You can't use chats on this phone until you agree again. Chats on your computers keep going.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Withdraw`,
          style: "destructive",
          onPress: () => {
            withdrawFromAi().catch(() =>
              Alert.alert(t`Not withdrawn`, t`Try again.`),
            );
          },
        },
      ],
    );

  return (
    <>
      <Stack.Screen options={{ title: t`AI data use` }} />
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-6 pb-safe-offset-4 pt-4"
        contentInsetAdjustmentBehavior="automatic"
      >
        <AiData />
        <View className="mt-10">
          <CtaButton
            label={t`Withdraw consent`}
            secondary
            destructive
            onPress={onWithdraw}
          />
        </View>
      </ScrollView>
    </>
  );
}
