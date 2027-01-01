import { useLingui } from "@lingui/react/macro";
import { Stack } from "expo-router";
import { ScrollView } from "react-native";
import { AiData } from "@/components/ai-data";

/** `/settings/ai-data`: what the user agreed to after signing in. */
export default function AiDataScreen() {
  const { t } = useLingui();
  return (
    <>
      <Stack.Screen options={{ title: t`AI data use` }} />
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-6 pb-8 pt-4"
        contentInsetAdjustmentBehavior="automatic"
      >
        <AiData />
      </ScrollView>
    </>
  );
}
