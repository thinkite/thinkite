import { Button, Form, Host, Section, Text } from "@expo/ui/swift-ui";
import { lineLimit, truncationMode } from "@expo/ui/swift-ui/modifiers";
import { router, Stack } from "expo-router";
import { Alert } from "react-native";
import { account, useAccount } from "@/lib/account-instance";

/**
 * `/settings/account`, iOS-only (see settings/index.ios.tsx for why this is
 * SwiftUI): signing out, and deleting the account, which the App Store
 * requires of an app that creates them.
 */
export default function SettingsAccountScreen() {
  const email = useAccount((s) => s.user?.email ?? "");

  const onSignOut = () => {
    Alert.alert(
      "Sign out?",
      "Your computers stay in your account. Sign in again to use them from this phone.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Sign out", onPress: () => void account.signOut() },
      ],
    );
  };

  return (
    <>
      <Stack.Screen options={{ title: "Account" }} />
      <Host style={{ flex: 1 }}>
        <Form>
          <Section title="Signed in as">
            <Text modifiers={[lineLimit(1), truncationMode("middle")]}>
              {email}
            </Text>
            <Button label="Sign out" onPress={onSignOut} />
          </Section>
          <Section>
            <Button
              role="destructive"
              label="Delete account…"
              onPress={() => router.push("/settings/delete-account")}
            />
          </Section>
        </Form>
      </Host>
    </>
  );
}
