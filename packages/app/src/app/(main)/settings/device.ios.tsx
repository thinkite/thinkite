import {
  Button,
  Form,
  Host,
  HStack,
  Section,
  Spacer,
  Text,
} from "@expo/ui/swift-ui";
import { foregroundStyle } from "@expo/ui/swift-ui/modifiers";
import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useDevices } from "@/hooks/use-devices";
import { confirmRemoval } from "@/lib/confirm-removal";

const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString(i18n.locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/** Another device of the account that is not a computer: a phone. */
export default function SettingsDeviceScreen() {
  const { t } = useLingui();
  const { id } = useLocalSearchParams<{ id: string }>();
  const device = useDevices().data?.find((one) => one.id === id);
  return (
    <>
      <Stack.Screen options={{ title: device?.name ?? t`Web browser` }} />
      <Host style={{ flex: 1 }}>
        {device && (
          <Form>
            <Section>
              <HStack alignment="center" spacing={8}>
                <Text
                  modifiers={[foregroundStyle("primary")]}
                >{t`Signed in`}</Text>
                <Spacer />
                <Text modifiers={[foregroundStyle("#8E8E93")]}>
                  {dayOf(device.createdAt)}
                </Text>
              </HStack>
            </Section>
            <Section>
              <Button
                role="destructive"
                label={t`Remove from account`}
                onPress={() => confirmRemoval(device, () => router.back())}
              />
            </Section>
          </Form>
        )}
      </Host>
    </>
  );
}
