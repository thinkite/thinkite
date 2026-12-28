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
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useDevices } from "@/hooks/use-devices";
import { confirmRemoval } from "@/lib/confirm-removal";

const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/** Another device of the account that cannot be used from here: a phone, or
 *  a computer whose remote control is off. */
export default function SettingsDeviceScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const device = useDevices().data?.find((one) => one.id === id);
  return (
    <>
      <Stack.Screen options={{ title: device?.name ?? "Device" }} />
      <Host style={{ flex: 1 }}>
        {device && (
          <Form>
            <Section>
              <Row
                label="Signed in"
                value={device.createdAt ? dayOf(device.createdAt) : "No"}
              />
              {!device.isIn && <Row label="Your API keys" value="Not shared" />}
            </Section>
            <Section>
              <Button
                role="destructive"
                label="Remove from account"
                onPress={() => confirmRemoval(device, () => router.back())}
              />
            </Section>
          </Form>
        )}
      </Host>
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <HStack alignment="center" spacing={8}>
      <Text modifiers={[foregroundStyle("primary")]}>{label}</Text>
      <Spacer />
      <Text modifiers={[foregroundStyle("#8E8E93")]}>{value}</Text>
    </HStack>
  );
}
