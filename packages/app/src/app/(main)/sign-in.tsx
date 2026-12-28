import { Stack } from "expo-router";
import { useState } from "react";
import { Linking, Pressable, Text, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { CodeForm } from "@/components/code-form";
import { CtaButton } from "@/components/cta-button";
import { JoinStep } from "@/components/join-step";
import { ThinkiteMark } from "@/components/thinkite-mark";
import { account, messageOf, useAccount } from "@/lib/account-instance";

/**
 * `/sign-in`: all there is until someone is signed in (see
 * `(main)/_layout.tsx`). An email address, then the code sent to it; an
 * address the service hasn't seen becomes a new account, so there is no
 * separate sign-up. If the account has other devices, one of them has to
 * let this one in. Signing in flips the route gate, which leaves this
 * screen by itself.
 */
export default function SignInRoute() {
  const joining = useAccount((s) => s.joining);
  return (
    <KeyboardAvoidingView
      behavior="padding"
      className="flex-1 bg-white dark:bg-black"
    >
      {joining ? <JoinStep {...joining} /> : <EmailSteps />}
    </KeyboardAvoidingView>
  );
}

function EmailSteps() {
  const signedOut = useAccount((s) => s.notice?.type === "signed_out");
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const address = email.trim();

  const send = async () => {
    if (busy || address === "") return;
    setBusy(true);
    setError(null);
    try {
      await account.sendCode(address);
      setStep("code");
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {step === "code" ? (
        <Stack.Toolbar placement="left">
          <Stack.Toolbar.Button
            icon="chevron.left"
            accessibilityLabel="Back"
            onPress={() => setStep("email")}
          />
        </Stack.Toolbar>
      ) : null}
      <View className="flex-1 px-6 pb-safe-offset-4 pt-safe">
        <View className="flex-1 justify-center">
          {/* Not beside the back button: on a small phone, with the
              keyboard up, the two would meet. */}
          {step === "email" ? <ThinkiteMark size={64} /> : null}
          <Text className="mt-4 text-3xl font-bold text-black dark:text-white">
            {step === "email" ? "thinkite" : "Check your email"}
          </Text>
          <Text className="mt-2 text-base text-gray-500 dark:text-gray-400">
            {step === "email"
              ? signedOut
                ? "This phone was signed out. Another device may have removed it."
                : "Control the coding agent on your computer from your phone."
              : `Enter the 6-digit code sent to ${address}.`}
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
                  accessibilityLabel="Email"
                  placeholder="Email"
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
                    label="Continue"
                    disabled={address === ""}
                    busy={busy}
                    onPress={() => void send()}
                  />
                </View>
              </>
            ) : (
              <CodeForm
                label={`Code sent to ${address}`}
                submitLabel="Sign in"
                onSubmit={(code) => account.signIn(address, code)}
                onResend={() => account.sendCode(address)}
              />
            )}
          </View>
        </View>

        {step === "email" ? (
          <Pressable
            className="mt-4 self-center"
            hitSlop={8}
            onPress={() => void Linking.openURL("https://thinkite.dev/mac")}
          >
            <Text className="text-sm text-gray-500 dark:text-gray-400">
              Need the Mac app?{" "}
              <Text className="text-gray-900 underline dark:text-gray-200">
                thinkite.dev/mac
              </Text>
            </Text>
          </Pressable>
        ) : null}
      </View>
    </>
  );
}
