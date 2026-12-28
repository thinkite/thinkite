import { Form, Host, Section, Text } from "@expo/ui/swift-ui";
import { foregroundStyle } from "@expo/ui/swift-ui/modifiers";
import { displayName, refOf } from "@thinkite/client";
import { Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { useServerModels, useServerProviders } from "@/hooks/use-server-models";

/** The models of a provider on the computer that the app is on. */
export default function SettingsProviderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const name = useServerProviders().get(id) ?? "Models";
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const models = useServerModels().filter(
    (m) => m.providerID === id && displayName(m).toLowerCase().includes(wanted),
  );
  return (
    <>
      <Stack.Screen options={{ title: name }} />
      <Stack.SearchBar
        placeholder="Search models"
        hideWhenScrolling={false}
        autoCapitalize="none"
        onChangeText={(e) => setQuery(e.nativeEvent.text)}
        onCancelButtonPress={() => setQuery("")}
      />
      <Host style={{ flex: 1 }}>
        <Form>
          <Section>
            {models.map((m) => (
              <Text key={refOf(m)} modifiers={[foregroundStyle("primary")]}>
                {displayName(m)}
              </Text>
            ))}
            {models.length === 0 && (
              <Text modifiers={[foregroundStyle("#8E8E93")]}>
                No models found
              </Text>
            )}
          </Section>
        </Form>
      </Host>
    </>
  );
}
