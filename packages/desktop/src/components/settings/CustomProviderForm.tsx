import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { StackItem } from "@astryxdesign/core/Stack";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import {
  type CustomProvider,
  CustomProviderError,
  type IntegrationInfo,
} from "@thinkite/oc-client";
import { useState } from "react";
import { ocClient } from "../../lib/oc";
import { catalogKeys, invalidateCatalog } from "../../lib/query";
import { useFirstField, useLoad } from "./parts";
import { accountsOf, customId } from "./providers-model";
import { StepHeader } from "./StepHeader";

// The provider dialog's second step for an address of one's own, after Pi
// Roam's compatible endpoint: name, URL, API and key. The service reads the
// address's models before it saves, so a wrong address or key shows up here
// and not in a session. Only an address without a list asks for model IDs.

type Api = CustomProvider["api"];

const APIS: readonly {
  value: Api;
  label: string;
  suffix: string;
  example: string;
}[] = [
  {
    value: "chat-completions",
    label: "OpenAI Chat Completions",
    suffix: "openai-compatible",
    example: "http://localhost:11434/v1",
  },
  {
    value: "responses",
    label: "OpenAI Responses",
    suffix: "openai-compatible/responses",
    example: "https://api.example.com/v1",
  },
  {
    value: "messages",
    label: "Anthropic Messages",
    suffix: "anthropic-compatible",
    example: "https://api.example.com/anthropic",
  },
  {
    value: "generate-content",
    label: "Google Gemini",
    suffix: "google",
    example: "https://api.example.com/v1beta",
  },
];

type Saved = Required<Omit<CustomProvider, "key">>;

const EMPTY: Saved = {
  name: "Compatible endpoint",
  api: "chat-completions",
  url: "",
  models: [],
};

/** What is saved for the provider now. */
async function savedOf(id: string): Promise<Saved> {
  const [providers, models] = await Promise.all([
    ocClient.listProviders(),
    ocClient.listModels(),
  ]);
  const provider = providers.find((p) => p.id === id);
  if (provider === undefined) throw new Error("This provider is gone.");
  return {
    name: provider.name,
    api:
      APIS.find((a) => provider.package.endsWith(`/${a.suffix}`))?.value ??
      EMPTY.api,
    url: String(provider.settings?.baseURL ?? ""),
    models: models.filter((m) => m.providerID === id).map((m) => m.id),
  };
}

interface FormProps {
  /** The provider to change, null for a new one. */
  integration: IntegrationInfo | null;
  onBack: (() => void) | undefined;
  onDone: () => void;
}

export function CustomProviderForm(props: FormProps) {
  const { integration, onBack, onDone } = props;
  const { data, error } = useLoad(
    [...catalogKeys.all, "custom", integration?.id ?? null],
    () =>
      integration === null ? Promise.resolve(EMPTY) : savedOf(integration.id),
  );
  // The fields start from what is saved, so they wait for it.
  if (integration !== null && data === null)
    return (
      <Layout
        header={
          <StepHeader
            id={integration.id}
            name={integration.name}
            onBack={onBack}
            onDone={onDone}
          />
        }
        content={
          <LayoutContent>
            {error !== null ? <Banner status="error" title={error} /> : null}
          </LayoutContent>
        }
      />
    );
  const saved = data ?? EMPTY;
  // What was read before may be shown first; start again once it differs.
  return <Fields key={JSON.stringify(saved)} {...props} saved={saved} />;
}

function Fields({
  integration,
  saved,
  onBack,
  onDone,
}: FormProps & { saved: Saved }) {
  const showToast = useToast();
  const [name, setName] = useState(saved.name);
  const [api, setApi] = useState<Api>(saved.api);
  const [url, setUrl] = useState(saved.url);
  const [key, setKey] = useState("");
  const [models, setModels] = useState(saved.models.join("\n"));
  const [asksModels, setAsksModels] = useState(integration !== null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const first = useFirstField();
  const hasKey = integration !== null && accountsOf(integration).length > 0;
  const isComplete = name.trim() !== "" && url.trim() !== "";

  const run = (work: Promise<void>, done: string) => {
    setBusy(true);
    setError(null);
    return work
      .then(() => {
        void invalidateCatalog();
        showToast({ body: done, isAutoHide: true });
        onDone();
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
        if (err instanceof CustomProviderError && err.field === "models")
          setAsksModels(true);
        setConfirmDelete(false);
        setBusy(false);
      });
  };

  const send = async () => {
    const id =
      integration?.id ??
      customId(
        name,
        (await ocClient.listIntegrations()).map((i) => i.id),
      );
    await ocClient.saveCustomProvider(id, {
      name: name.trim(),
      api,
      url: url.trim(),
      ...(key.trim() !== "" ? { key: key.trim() } : {}),
      models: models.split(/[\s,]+/).filter((m) => m !== ""),
    });
  };

  const save = () => {
    if (!busy && isComplete) void run(send(), `Saved ${name.trim()}.`);
  };

  return (
    <>
      <Layout
        header={
          <StepHeader id="custom" name={name} onBack={onBack} onDone={onDone} />
        }
        content={
          <LayoutContent>
            <FormLayout direction="horizontal-labels">
              <TextInput
                label="Name"
                value={name}
                onChange={setName}
                onEnter={save}
              />
              <TextInput
                ref={first}
                label="URL"
                placeholder={APIS.find((a) => a.value === api)?.example ?? ""}
                hasAutoFocus
                hasSpellCheck={false}
                value={url}
                onChange={setUrl}
                onEnter={save}
              />
              <Selector
                label="API"
                options={APIS.map(({ value, label }) => ({ value, label }))}
                value={api}
                onChange={(next) => setApi(next as Api)}
              />
              <TextInput
                type="password"
                label="API key"
                placeholder={
                  hasKey
                    ? "Leave blank to keep the saved key"
                    : "A local server may need none"
                }
                htmlName="apiKey"
                autoComplete="off"
                value={key}
                onChange={setKey}
                onEnter={save}
              />
              {asksModels ? (
                <TextArea
                  label="Models"
                  placeholder={
                    integration === null
                      ? "One ID per line"
                      : "Leave blank to read the list again"
                  }
                  hasSpellCheck={false}
                  rows={3}
                  value={models}
                  onChange={setModels}
                />
              ) : null}
            </FormLayout>
            {error !== null ? (
              <div className="mt-4">
                <Banner status="error" title={error} />
              </div>
            ) : null}
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2}>
              {integration !== null ? (
                <Button
                  label="Delete"
                  variant="ghost"
                  isDisabled={busy}
                  onClick={() => setConfirmDelete(true)}
                />
              ) : null}
              <StackItem size="fill">{null}</StackItem>
              <Button
                label={integration === null ? "Continue" : "Save"}
                variant="primary"
                isLoading={busy}
                isDisabled={!isComplete}
                onClick={save}
              />
            </HStack>
          </LayoutFooter>
        }
      />
      {integration !== null ? (
        <AlertDialog
          isOpen={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${integration.name}?`}
          description="Its address and stored API key are removed, and its models are no longer available."
          actionLabel={`Delete ${integration.name}`}
          isActionLoading={busy}
          onAction={() =>
            run(
              ocClient.removeCustomProvider(integration.id),
              `Deleted ${integration.name}.`,
            )
          }
        />
      ) : null}
    </>
  );
}
