import {
  Button,
  Form,
  Host,
  HStack,
  Image,
  LabeledContent,
  Picker,
  ProgressView,
  SecureField,
  Section,
  Spacer,
  Text,
  TextField,
  useNativeState,
} from "@expo/ui/swift-ui";
import {
  autocorrectionDisabled,
  disabled,
  foregroundStyle,
  keyboardType,
  multilineTextAlignment,
  pickerStyle,
  scrollDismissesKeyboard,
  tag,
  textContentType,
  textInputAutocapitalization,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import {
  accountOf,
  addableOf,
  CUSTOM_APIS,
  type CustomProvider,
  customId,
  type IntegrationInfo,
  isConnected,
  isCustom,
  keySiteOf,
  modelIdsOf,
  NEW_CUSTOM,
  OwnServerError,
  takesChatGpt,
} from "@thinkite/client";
import { router, Stack, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { useCustomProvider, useIntegrations } from "@/hooks/use-integrations";
import { messageOf, useAccount } from "@/lib/account-instance";
import { signInToChatGpt } from "@/lib/chatgpt";
import { getClient, rereadCatalog } from "@/lib/client";
import { listenOn } from "@/lib/port-forward";
import { CUSTOM_NAME, nameOf } from "@/lib/provider-names";

/** In place of an ID: an address of the user's own that is new. */
const CUSTOM = "custom";

const GRAY = "#8E8E93";

/**
 * Connects a model provider on the computer that the app is on, or changes
 * one: the phone's twin of the desktop's ProviderDialog.tsx. Without an `id`
 * it lists what can be added, and each leads to this page again. What is
 * saved stays on the computer, which never shows a key again.
 */
export default function SettingsConnectScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { data, error } = useIntegrations();
  const provider = data?.find((one) => one.id === id);
  return (
    <>
      <Stack.Screen options={{ title: titleOf(id, provider) }} />
      <Host style={{ flex: 1 }}>
        {id === CUSTOM ? (
          <CustomForm provider={null} saved={NEW_CUSTOM} />
        ) : data === undefined ? (
          <Waiting error={error} />
        ) : id === undefined ? (
          <ProviderList all={data} />
        ) : provider === undefined ? null : isCustom(provider) ? (
          <SavedCustomForm provider={provider} />
        ) : (
          <KeyForm provider={provider} />
        )}
      </Host>
    </>
  );
}

function titleOf(id?: string, provider?: IntegrationInfo): string {
  if (id === undefined) return t`Add provider`;
  if (id === CUSTOM) return i18n._(CUSTOM_NAME);
  return provider ? nameOf(provider) : "";
}

function Waiting({ error }: { error: Error | null }) {
  return (
    <Form>
      <Section>
        {error ? (
          <Text modifiers={[foregroundStyle(GRAY)]}>{error.message}</Text>
        ) : (
          <ProgressView />
        )}
      </Section>
    </Form>
  );
}

function ProviderList({ all }: { all: readonly IntegrationInfo[] }) {
  const choices = [
    ...addableOf(all).map((one) => ({ id: one.id, name: nameOf(one) })),
    { id: CUSTOM, name: i18n._(CUSTOM_NAME) },
  ];
  return (
    <Form>
      <Section>
        {choices.map(({ id, name }) => (
          <Button
            key={id}
            onPress={() =>
              router.push({ pathname: "/settings/connect", params: { id } })
            }
          >
            <HStack alignment="center" spacing={8}>
              <Text modifiers={[foregroundStyle("primary")]}>{name}</Text>
              <Spacer />
              <Image systemName="chevron.right" size={14} color={GRAY} />
            </HStack>
          </Button>
        ))}
      </Section>
    </Form>
  );
}

/** One save at a time, and what went wrong with the last. `work` says false if
 *  the user did not go through with it. */
function useSave(isNew: boolean) {
  const [isSaving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = useAccount((s) => s.selected?.publicKey);
  const save = async (work: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      if ((await work()) !== false) {
        rereadCatalog();
        if (isNew && key)
          router.dismissTo({ pathname: "/settings/computer", params: { key } });
        else router.back();
      }
    } catch (err) {
      setError(err);
    }
    setSaving(false);
  };
  return { isSaving, error, save };
}

function SaveButton({
  label,
  isReady,
  isSaving,
  error,
  onPress,
}: {
  label: string;
  isReady: boolean;
  isSaving: boolean;
  error: unknown;
  onPress: () => void;
}) {
  const { t } = useLingui();
  return (
    <Section
      footer={
        error === null ? undefined : (
          <Text modifiers={[foregroundStyle("red")]}>{messageOf(error)}</Text>
        )
      }
    >
      <Button
        label={isSaving ? t`One moment…` : label}
        onPress={onPress}
        modifiers={[disabled(!isReady || isSaving)]}
      />
    </Section>
  );
}

/** The user signs in on the phone, for the computer. */
function ChatGptSection({ provider }: { provider: IntegrationInfo }) {
  const { t } = useLingui();
  const { isSaving, error, save } = useSave(!isConnected(provider));
  return (
    <Section
      footer={
        error === null ? (
          <Text>{t`Uses your ChatGPT plan: Go, Plus, Pro or Business.`}</Text>
        ) : (
          <Text modifiers={[foregroundStyle("red")]}>{messageOf(error)}</Text>
        )
      }
    >
      <Button
        label={isSaving ? t`One moment…` : t`Continue with ChatGPT`}
        modifiers={[disabled(isSaving)]}
        onPress={() =>
          void save(() =>
            signInToChatGpt(getClient(), provider.id, {
              listen: listenOn,
              open: (url) => WebBrowser.openAuthSessionAsync(url),
              close: WebBrowser.dismissAuthSession,
            }),
          )
        }
      />
    </Section>
  );
}

function KeyForm({ provider }: { provider: IntegrationInfo }) {
  const { t } = useLingui();
  const [key, setKey] = useState("");
  const hasPlan = takesChatGpt(provider);
  const isNew = !isConnected(provider);
  const { isSaving, error, save } = useSave(isNew);
  const site = keySiteOf(provider);
  const computer = useAccount((s) => s.selected?.name);
  return (
    <Form modifiers={[scrollDismissesKeyboard("immediately")]}>
      {hasPlan && <ChatGptSection provider={provider} />}
      <Section
        title={isNew ? t`API key` : t`New API key`}
        footer={
          <Text>
            {site
              ? t`From ${site}. Stored on ${computer}.`
              : t`Stored on ${computer}.`}
          </Text>
        }
      >
        <SecureField
          autoFocus={!hasPlan}
          placeholder={t`Paste it here`}
          onTextChange={setKey}
          // Not one of the user's passwords.
          modifiers={[textContentType("oneTimeCode")]}
        />
      </Section>
      <SaveButton
        label={isNew ? t`Connect` : t`Save`}
        isReady={key.trim() !== ""}
        isSaving={isSaving}
        error={error}
        onPress={() =>
          void save(() => getClient().connectKey(provider.id, key.trim()))
        }
      />
    </Form>
  );
}

/** The form for one that exists starts from what is saved. */
function SavedCustomForm({ provider }: { provider: IntegrationInfo }) {
  const { data, error } = useCustomProvider(provider.id, true);
  if (data === undefined) return <Waiting error={error} />;
  return <CustomForm provider={provider} saved={data} />;
}

const PLAIN = [autocorrectionDisabled(), textInputAutocapitalization("never")];

/** An address of the user's own. The computer reads its models before it
 *  saves, so a wrong address or key shows up here. Only an address without a
 *  list of them asks for model IDs. */
function CustomForm({
  provider,
  saved,
}: {
  /** Null for a new one. */
  provider: IntegrationInfo | null;
  saved: Omit<CustomProvider, "key">;
}) {
  const { t } = useLingui();
  const [name, setName] = useState(saved.name);
  const [api, setApi] = useState(saved.api);
  const [url, setUrl] = useState(saved.url);
  const [key, setKey] = useState("");
  const [models, setModels] = useState(saved.models.join("\n"));
  const nameField = useNativeState(name);
  const urlField = useNativeState(url);
  const modelsField = useNativeState(models);
  const { isSaving, error, save } = useSave(provider === null);
  const [asksModels, setAsksModels] = useState(saved.models.length > 0);
  if (
    error instanceof OwnServerError &&
    error.field === "models" &&
    !asksModels
  )
    setAsksModels(true);
  const hasKey = provider !== null && accountOf(provider) !== undefined;

  const send = async () => {
    const client = getClient();
    const id =
      provider?.id ??
      customId(
        name,
        (await client.listIntegrations()).map((one) => one.id),
      );
    await client.saveCustomProvider(id, {
      name: name.trim(),
      api,
      url: url.trim(),
      ...(key.trim() !== "" ? { key: key.trim() } : {}),
      models: modelIdsOf(models),
    });
  };

  return (
    <Form modifiers={[scrollDismissesKeyboard("immediately")]}>
      <Section>
        <LabeledContent label={t`Name`}>
          <TextField
            text={nameField}
            onTextChange={setName}
            placeholder={t`Required`}
            modifiers={[multilineTextAlignment("trailing")]}
          />
        </LabeledContent>
        <LabeledContent label="URL">
          <TextField
            text={urlField}
            onTextChange={setUrl}
            placeholder={CUSTOM_APIS.find((one) => one.value === api)?.example}
            modifiers={[
              ...PLAIN,
              keyboardType("url"),
              // Or iOS takes it for a user name, as a key follows.
              textContentType("URL"),
              multilineTextAlignment("trailing"),
            ]}
          />
        </LabeledContent>
        <Picker
          label="API"
          selection={api}
          onSelectionChange={(next: string) =>
            setApi(next as CustomProvider["api"])
          }
          modifiers={[pickerStyle("menu"), tint("secondary")]}
        >
          {CUSTOM_APIS.map(({ value, label }) => (
            <Text key={value} modifiers={[tag(value)]}>
              {label}
            </Text>
          ))}
        </Picker>
      </Section>
      <Section title={t`API key (optional)`}>
        <SecureField
          placeholder={hasKey ? t`Leave blank to keep the saved key` : ""}
          onTextChange={setKey}
          modifiers={[textContentType("oneTimeCode")]}
        />
      </Section>
      {asksModels && (
        <Section title={t`Models`}>
          <TextField
            axis="vertical"
            text={modelsField}
            onTextChange={setModels}
            placeholder={t`One ID per line`}
            modifiers={PLAIN}
          />
        </Section>
      )}
      <SaveButton
        label={provider === null ? t`Connect` : t`Save`}
        isReady={name.trim() !== "" && url.trim() !== ""}
        isSaving={isSaving}
        error={error}
        onPress={() => void save(send)}
      />
    </Form>
  );
}
