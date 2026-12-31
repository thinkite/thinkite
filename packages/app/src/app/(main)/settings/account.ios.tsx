import { Button, Form, Host, Section, Text } from "@expo/ui/swift-ui";
import { lineLimit, truncationMode } from "@expo/ui/swift-ui/modifiers";
import { useLingui } from "@lingui/react/macro";
import { router, Stack } from "expo-router";
import { useAccount } from "@/lib/account-instance";

/**
 * `/settings/account`, iOS-only (see settings/index.ios.tsx for why this is
 * SwiftUI): deleting the account, which the App Store requires of an app that
 * creates them.
 */
export default function SettingsAccountScreen() {
  const { t } = useLingui();
  const email = useAccount((s) => s.user?.email ?? "");

  return (
    <>
      <Stack.Screen options={{ title: t`Account` }} />
      <Host style={{ flex: 1 }}>
        <Form>
          <Section title={t`Signed in as`}>
            <Text modifiers={[lineLimit(1), truncationMode("middle")]}>
              {email}
            </Text>
          </Section>
          <Section>
            <Button
              role="destructive"
              label={t`Delete account…`}
              onPress={() => router.push("/settings/delete-account")}
            />
          </Section>
        </Form>
      </Host>
    </>
  );
}
