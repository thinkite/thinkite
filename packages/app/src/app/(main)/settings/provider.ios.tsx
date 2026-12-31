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
import { useLingui } from "@lingui/react/macro";
import {
  accountOf,
  displayName,
  envDetected,
  type IntegrationInfo,
  isCustom,
  refOf,
} from "@thinkite/client";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { useCustomProvider, useIntegrations } from "@/hooks/use-integrations";
import { useServerModels } from "@/hooks/use-server-models";
import { messageOf, useAccount } from "@/lib/account-instance";
import { getClient, rereadCatalog } from "@/lib/client";
import { nameOf } from "@/lib/provider-names";

/** A provider on the computer that the app is on: how it is connected, and
 *  its models. */
export default function SettingsProviderScreen() {
  const { t } = useLingui();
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
        placeholder={t`Search models`}
        hideWhenScrolling={false}
        autoCapitalize="none"
        onChangeText={(e) => setQuery(e.nativeEvent.text)}
        onCancelButtonPress={() => setQuery("")}
      />
      <Host style={{ flex: 1 }}>
        <Form>
          {provider && wanted === "" && <Connection provider={provider} />}
          <Section title={t`Models`}>
            {models.map((m) => (
              <Text key={refOf(m)} modifiers={[foregroundStyle("primary")]}>
                {displayName(m)}
              </Text>
            ))}
            {models.length === 0 && (
              <Text modifiers={[foregroundStyle("#8E8E93")]}>
                {t`No models found`}
              </Text>
            )}
          </Section>
        </Form>
      </Host>
    </>
  );
}

function Connection({ provider }: { provider: IntegrationInfo }) {
  const { t } = useLingui();
  const computer = useAccount((s) => s.selected?.name);
  const isOwn = isCustom(provider);
  const { data: saved } = useCustomProvider(provider.id, isOwn);
  const env = envDetected(provider);
  const account = accountOf(provider);
  const isPlan = account?.method === "oauth";

  const onDisconnect = () =>
    Alert.alert(
      t`Disconnect ${nameOf(provider)}?`,
      isOwn
        ? t`Its address and API key are removed from ${computer}.`
        : env === null
          ? isPlan
            ? t`${computer} no longer uses your ChatGPT plan.`
            : t`Its API key is removed from ${computer}.`
          : isPlan
            ? t`${computer} no longer uses your ChatGPT plan. It stays connected through ${env}.`
            : t`Its API key is removed from ${computer}. It stays connected through ${env}.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Disconnect`,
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
              (err: unknown) =>
                Alert.alert(t`Not disconnected`, messageOf(err)),
            );
          },
        },
      ],
    );

  return (
    <Section>
      <HStack alignment="center" spacing={8}>
        <Text>{isOwn ? "URL" : isPlan ? t`ChatGPT plan` : t`API key`}</Text>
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
                : t`Stored on ${computer}`
              : t`From ${env}`}
        </Text>
      </HStack>
      {(isOwn || account) && (
        <>
          <Button
            label={
              isOwn ? t`Change` : isPlan ? t`Use an API key` : t`Replace key`
            }
            onPress={() =>
              router.push({
                pathname: "/settings/connect",
                params: { id: provider.id },
              })
            }
          />
          <Button
            role="destructive"
            label={t`Disconnect`}
            onPress={onDisconnect}
          />
        </>
      )}
    </Section>
  );
}
