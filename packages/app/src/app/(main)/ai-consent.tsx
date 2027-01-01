import { useLingui } from "@lingui/react/macro";
import { ScrollView, Text, View } from "react-native";
import { AiData } from "@/components/ai-data";
import { CtaButton } from "@/components/cta-button";
import { PrivacyLink } from "@/components/privacy-link";
import { ThinkiteMark } from "@/components/thinkite-mark";
import { account } from "@/lib/account-instance";
import { agreeToAi } from "@/lib/ai-consent";

/**
 * `/ai-consent`: asked once after signing in, before anything can be sent
 * (see lib/ai-consent.ts). Agreeing flips the route gate in
 * `(main)/_layout.tsx`. The app does nothing without a model, so the other
 * way is out.
 */
export default function AiConsentRoute() {
  const { t } = useLingui();
  return (
    <View className="flex-1 bg-white dark:bg-black">
      <ScrollView
        contentContainerClassName="grow justify-center px-6 pb-6 pt-safe-offset-6"
        alwaysBounceVertical={false}
      >
        <ThinkiteMark size={64} />
        <Text className="mb-6 mt-4 text-3xl font-bold text-black dark:text-white">
          {t`Your content goes to an AI provider`}
        </Text>
        <AiData />
      </ScrollView>
      <View className="gap-3 px-6 pb-safe-offset-4 pt-3">
        <PrivacyLink />
        <View className="mt-1">
          <CtaButton label={t`Agree and continue`} onPress={agreeToAi} />
        </View>
        <CtaButton
          label={t`Sign out`}
          secondary
          onPress={() => void account.signOut()}
        />
      </View>
    </View>
  );
}
