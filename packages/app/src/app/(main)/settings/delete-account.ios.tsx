import { useLingui } from "@lingui/react/macro";
import { Stack } from "expo-router";
import { useState } from "react";
import { Text, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { CodeForm } from "@/components/code-form";
import { CtaButton } from "@/components/cta-button";
import { account, messageOf, useAccount } from "@/lib/account-instance";

/**
 * `/settings/delete-account`: says what goes, then asks for a code sent to
 * the account's address (see `deleteAccount` in account.ts for why). With
 * the account gone, the route gate leaves for the sign-in screen.
 */
export default function DeleteAccountScreen() {
  const { t } = useLingui();
  const email = useAccount((s) => s.user?.email ?? "");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await account.sendDeleteCode();
      setSent(true);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Stack.Screen options={{ title: t`Delete account` }} />
      <KeyboardAwareScrollView
        className="flex-1"
        contentContainerClassName="px-6 pb-8"
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        // Keeps what belongs to the field, down to "Send a new code", in view.
        bottomOffset={112}
        // The other mode leaves the page scrolled once the keyboard is gone.
        mode="layout"
      >
        <Text className="mt-4 text-base text-black dark:text-white">
          {t`This deletes the Thinkite account ${email} and its list of computers. Every device is signed out. It can't be undone.`}
        </Text>
        <Text className="mt-3 text-base text-gray-500 dark:text-gray-400">
          {t`Your sessions and projects are on your computers, and stay there.`}
        </Text>
        <View className="mt-8">
          {sent ? (
            <>
              <Text className="mb-4 text-base text-gray-500 dark:text-gray-400">
                {t`To confirm, enter the 6-digit code sent to ${email}.`}
              </Text>
              <CodeForm
                email={email}
                submitLabel={t`Delete account`}
                destructive
                onSubmit={(code) => account.deleteAccount(code)}
                onResend={() => account.sendDeleteCode()}
              />
            </>
          ) : (
            <>
              <CtaButton
                label={t`Email me a code`}
                busy={busy}
                onPress={() => void send()}
              />
              {error === null ? null : (
                <Text className="mt-3 text-center text-sm text-red-500">
                  {error}
                </Text>
              )}
            </>
          )}
        </View>
      </KeyboardAwareScrollView>
    </>
  );
}
