import { useLingui } from "@lingui/react/macro";
import { Stack } from "expo-router";
import { useState } from "react";
import { Linking, Pressable, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { CodeForm } from "@/components/code-form";
import { CtaButton } from "@/components/cta-button";
import { PrivacyLink } from "@/components/privacy-link";
import { type Provider, ProviderButton } from "@/components/provider-button";
import { ThinkiteMark } from "@/components/thinkite-mark";
import { account, messageOf, useAccount } from "@/lib/account-instance";

/**
 * `/sign-in`: all there is until someone is signed in (see
 * `(main)/_layout.tsx`). An email address, then the code sent to it, or
 * Apple or Google; an address the service hasn't seen becomes a new account, so there
 * is no separate sign-up. Signing in flips the route gate, which leaves this
 * screen by itself.
 */
export default function SignInRoute() {
  const { t } = useLingui();
  const signedOut = useAccount((s) => s.notice?.type === "signed_out");
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState<"email" | Provider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const address = email.trim();

  const run = async (way: typeof busy, work: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(way);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  };
  const send = () =>
    run("email", async () => {
      if (address === "") return;
      await account.sendCode(address);
      setStep("code");
    });

  return (
    // The keyboard covers the lower part of the page instead of squeezing it
    // all above itself. A drag, or a tap beside the fields, puts it away.
    <KeyboardAwareScrollView
      className="flex-1 bg-white dark:bg-black"
      contentContainerClassName="grow px-6 pb-safe-offset-4 pt-safe"
      alwaysBounceVertical={false}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      // On a small phone: keeps the button under the field in view.
      bottomOffset={96}
    >
      {step === "code" ? (
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button
            icon="chevron.left"
            accessibilityLabel={t`Back`}
            onPress={() => setStep("email")}
          />
        </Stack.Toolbar>
      ) : null}
      {/* The code is asked for with the keyboard up from the start, so that
          step stays above it. */}
      <View className={step === "email" ? "grow justify-center" : "grow pt-24"}>
        {/* Not beside the back button: on a small phone, with the keyboard
            up, the two would meet. */}
        {step === "email" ? <ThinkiteMark size={64} /> : null}
        <Text className="mt-4 text-3xl font-bold text-black dark:text-white">
          {step === "email" ? "Thinkite" : t`Check your email`}
        </Text>
        <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
          {step === "email"
            ? signedOut
              ? t`This phone was signed out. Another device may have removed it.`
              : t`Control the coding agent on your computer from your phone.`
            : t`Enter the 6-digit code sent to ${address}.`}
        </Text>

        <View className="mt-8">
          {step === "email" ? (
            <>
              <TextInput
                className={`rounded-2xl border bg-gray-100 px-4 py-3.5 text-black dark:bg-neutral-900 dark:text-white ${
                  error === null ? "border-transparent" : "border-red-500"
                }`}
                // Not text-lg: its line height sets the text low.
                style={{ fontSize: 18 }}
                accessibilityLabel={t`Email`}
                placeholder={t`Email`}
                placeholderTextColor="#8E8E93"
                keyboardType="email-address"
                textContentType="emailAddress"
                autoComplete="email"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="next"
                submitBehavior="submit"
                value={email}
                onChangeText={(next) => {
                  setEmail(next);
                  setError(null);
                }}
                onSubmitEditing={() => void send()}
              />
              {error === null ? null : (
                <Text className="mt-2 text-sm text-red-500">{error}</Text>
              )}
              <View className="mt-4">
                <CtaButton
                  label={t`Continue`}
                  disabled={address === "" || busy !== null}
                  busy={busy === "email"}
                  onPress={() => void send()}
                />
              </View>
              {(["apple", "google"] as const).map((provider) => (
                <View key={provider} className="mt-3">
                  <ProviderButton
                    provider={provider}
                    disabled={busy !== null}
                    busy={busy === provider}
                    onPress={() =>
                      void run(provider, () => account.signInWith(provider))
                    }
                  />
                </View>
              ))}
            </>
          ) : (
            <CodeForm
              email={address}
              submitLabel={t`Sign in`}
              onSubmit={(code) => account.signIn(address, code)}
              onResend={() => account.sendCode(address)}
            />
          )}
        </View>
      </View>

      {step === "email" ? (
        <View className="mt-4 gap-3">
          <Pressable
            className="self-center"
            hitSlop={8}
            onPress={() => void Linking.openURL("https://thinkite.dev")}
          >
            <Text className="text-sm text-gray-500 dark:text-gray-400">
              {t`Need it on your computer?`}{" "}
              <Text className="text-gray-900 underline dark:text-gray-200">
                thinkite.dev
              </Text>
            </Text>
          </Pressable>
          <PrivacyLink />
        </View>
      ) : null}
    </KeyboardAwareScrollView>
  );
}
