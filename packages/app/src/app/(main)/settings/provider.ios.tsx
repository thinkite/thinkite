import {
  Button,
  Form,
  Host,
  HStack,
  Section,
  Spacer,
  Text,
} from "@expo/ui/swift-ui";
import {
  foregroundStyle,
  lineLimit,
  truncationMode,
} from "@expo/ui/swift-ui/modifiers";
import {
  accountOf,
  displayName,
  envDetected,
  type IntegrationInfo,
  isCustom,
  nameOf,
  refOf,
} from "@thinkite/client";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { useCustomProvider, useIntegrations } from "@/hooks/use-integrations";
import { useServerModels } from "@/hooks/use-server-models";
import { messageOf, useAccount } from "@/lib/account-instance";
import { getClient, rereadCatalog } from "@/lib/client";

/** A provider on the computer that the app is on: how it is connected, and
 *  its models. */
export default function SettingsProviderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const provider = useIntegrations().data?.find((one) => one.id === id);
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const models = useServerModels().filter(
    (m) => m.providerID === id && displayName(m).toLowerCase().includes(wanted),
  );
  return (
    <>
      <Stack.Screen options={{ title: provider ? nameOf(provider) : "" }} />
      <Stack.SearchBar
        placeholder="Search models"
        hideWhenScrolling={false}
        autoCapitalize="none"
        onChangeText={(e) => setQuery(e.nativeEvent.text)}
        onCancelButtonPress={() => setQuery("")}
      />
      <Host style={{ flex: 1 }}>
        <Form>
          {provider && wanted === "" && <Connection provider={provider} />}
          <Section title="Models">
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

function Connection({ provider }: { provider: IntegrationInfo }) {
  const computer = useAccount((s) => s.selected?.name);
  const isOwn = isCustom(provider);
  const { data: saved } = useCustomProvider(provider.id, isOwn);
  const env = envDetected(provider);
  const account = accountOf(provider);
  const isPlan = account?.method === "oauth";

  const onDisconnect = () =>
    Alert.alert(
      `Disconnect ${nameOf(provider)}?`,
      isOwn
        ? `Its address and API key are removed from ${computer}.`
        : `${isPlan ? `${computer} no longer uses your ChatGPT plan.` : `Its API key is removed from ${computer}.`}${env === null ? "" : ` It stays connected through ${env}.`}`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => {
            const work = isOwn
              ? getClient().removeCustomProvider(provider.id)
              : getClient().removeCredential(account?.id ?? "");
            work.then(
              () => {
                rereadCatalog();
                router.back();
              },
              (err: unknown) => Alert.alert("Not disconnected", messageOf(err)),
            );
          },
        },
      ],
    );

  return (
    <Section>
      <HStack alignment="center" spacing={8}>
        <Text>{isOwn ? "URL" : isPlan ? "ChatGPT plan" : "API key"}</Text>
        <Spacer />
        <Text
          modifiers={[
            foregroundStyle("#8E8E93"),
            lineLimit(1),
            truncationMode("middle"),
          ]}
        >
          {isOwn
            ? (saved?.url ?? "")
            : account
              ? isPlan
                ? account.label
                : `Stored on ${computer}`
              : `From ${env}`}
        </Text>
      </HStack>
      {(isOwn || account) && (
        <>
          <Button
            label={isOwn ? "Change" : isPlan ? "Use an API key" : "Replace key"}
            onPress={() =>
              router.push({
                pathname: "/settings/connect",
                params: { id: provider.id },
              })
            }
          />
          <Button
            role="destructive"
            label="Disconnect"
            onPress={onDisconnect}
          />
        </>
      )}
    </Section>
  );
}
