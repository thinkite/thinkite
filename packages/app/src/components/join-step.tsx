import { Stack } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { CodeForm } from "@/components/code-form";
import { CtaButton } from "@/components/cta-button";
import { account, messageOf } from "@/lib/account-instance";

/**
 * The last step of signing in, if the account has other devices: the user
 * enters this code on one of them. Closes by itself once they did.
 */
export function JoinStep({
  email,
  code,
}: {
  email: string;
  code: string | null;
}) {
  const [isMailed, setMailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };
  const startOver = () =>
    Alert.alert(
      "Start over with this phone?",
      "Your other devices are signed out and lose your account's API keys. If a device was lost or stolen, also replace the keys at your providers.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Continue",
          style: "destructive",
          onPress: () =>
            void run(async () => {
              await account.sendStartOverCode();
              setMailed(true);
            }),
        },
      ],
    );

  return (
    <View className="flex-1 px-6 pb-safe-offset-4 pt-safe">
      {isMailed ? (
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button
            icon="chevron.left"
            accessibilityLabel="Back"
            onPress={() => setMailed(false)}
          />
        </Stack.Toolbar>
      ) : null}
      <View className="flex-1 justify-center">
        <Text className="text-3xl font-bold text-black dark:text-white">
          {isMailed ? "Check your email" : "Enter this code on another device"}
        </Text>
        <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
          {isMailed
            ? `Enter the 6-digit code sent to ${email}.`
            : `Use one that is signed in as ${email}.`}
        </Text>
        <View className="mt-8">
          {isMailed ? (
            <CodeForm
              label={`Code sent to ${email}`}
              submitLabel="Start over"
              onSubmit={account.startOver}
              onResend={account.sendStartOverCode}
            />
          ) : code ? (
            <View className="rounded-2xl bg-gray-100 py-5 dark:bg-neutral-900">
              <Text
                className="text-center font-semibold text-black dark:text-white"
                style={{
                  fontSize: 34,
                  letterSpacing: 4,
                  fontVariant: ["tabular-nums"],
                }}
                accessibilityLabel={`Code ${code.split("").join(" ")}`}
              >
                {`${code.slice(0, 3)} ${code.slice(3)}`}
              </Text>
            </View>
          ) : (
            <CtaButton
              label="Get a new code"
              busy={busy}
              onPress={() => void run(account.newJoinCode)}
            />
          )}
          {error === null ? null : (
            <Text className="mt-3 text-center text-sm text-red-500">
              {error}
            </Text>
          )}
        </View>
      </View>
      {isMailed ? null : (
        <View className="items-center gap-4">
          <TextButton
            label="I lost my other devices"
            disabled={busy}
            onPress={startOver}
          />
          <TextButton
            label="Use another account"
            disabled={busy}
            onPress={() => void account.signOut()}
          />
        </View>
      )}
    </View>
  );
}

function TextButton({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={8}
      disabled={disabled}
      onPress={onPress}
    >
      <Text className="text-base text-gray-900 dark:text-gray-200">
        {label}
      </Text>
    </Pressable>
  );
}
