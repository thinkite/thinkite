import { useQuery } from "@tanstack/react-query";
import {
  type CustomProvider,
  CustomProviderError,
  type IntegrationInfo,
} from "@thinkite/oc-client";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ocClient } from "@/lib/oc";
import {
  accountsOf,
  addableOf,
  customId,
  isConnected,
  isCustom,
  keySiteOf,
  nameOf,
} from "@/lib/providers";
import { catalogKeys, invalidateCatalog } from "@/lib/query";
import { messageOf, Note, Row, Section } from "./parts";
import { ProviderIcon } from "./ProviderIcon";

// The small dialog that adds a model provider, in two steps: which one, then
// its API key. The last choice is any other address with a compatible API.
// For a provider there already it opens at the second step, to change it.

/** The list, an address of one's own, or a provider of the list. */
export type Step = "add" | "custom" | IntegrationInfo;

export const CUSTOM_NAME = "Compatible endpoint";

export const integrationsQuery = {
  queryKey: catalogKeys.integrations,
  queryFn: () => ocClient.listIntegrations(),
};

/** One save at a time, and what went wrong with the last. */
function useSave(onDone: () => void) {
  const [isSaving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const save = (work: () => Promise<unknown>) => {
    if (isSaving) return;
    setSaving(true);
    setError(null);
    work()
      .then(() => {
        void invalidateCatalog();
        onDone();
      })
      .catch(setError)
      .finally(() => setSaving(false));
  };
  return { isSaving, error, save, clear: () => setError(null) };
}

function Form({
  children,
  submit,
  isReady,
  isSaving,
  onSubmit,
}: {
  children: ReactNode;
  submit: string;
  isReady: boolean;
  isSaving: boolean;
  onSubmit: () => void;
}) {
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (isReady) onSubmit();
      }}
    >
      <FieldGroup className="gap-4">{children}</FieldGroup>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          Cancel
        </DialogClose>
        <Button type="submit" disabled={!isReady || isSaving}>
          {isSaving && <Spinner />}
          {submit}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** A new API key, or one in place of the one it has. */
function KeyForm({
  provider,
  onDone,
}: {
  provider: IntegrationInfo;
  onDone: () => void;
}) {
  const [key, setKey] = useState("");
  const { isSaving, error, save, clear } = useSave(onDone);
  const site = keySiteOf(provider);
  const send = async () => {
    const previous = accountsOf(provider);
    // A replaced key keeps its name. The new one is in use from now on, so
    // the others can go.
    await ocClient.connectKey(
      provider.id,
      key.trim(),
      undefined,
      previous[0]?.label,
    );
    await Promise.all(previous.map((a) => ocClient.removeCredential(a.id)));
  };
  return (
    <Form
      submit={isConnected(provider) ? "Save" : "Connect"}
      isReady={key.trim() !== ""}
      isSaving={isSaving}
      onSubmit={() => save(send)}
    >
      <Field data-invalid={error !== null}>
        <FieldLabel htmlFor="provider-key">API key</FieldLabel>
        <Input
          id="provider-key"
          type="password"
          autoFocus
          autoComplete="off"
          aria-invalid={error !== null}
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            clear();
          }}
        />
        {site && <FieldDescription>From {site}</FieldDescription>}
        {error !== null && <FieldError>{messageOf(error)}</FieldError>}
      </Field>
    </Form>
  );
}

type Api = CustomProvider["api"];

const APIS: readonly { value: Api; label: string; example: string }[] = [
  {
    value: "chat-completions",
    label: "OpenAI Chat Completions",
    example: "http://localhost:11434/v1",
  },
  {
    value: "responses",
    label: "OpenAI Responses",
    example: "https://api.example.com/v1",
  },
  {
    value: "messages",
    label: "Anthropic Messages",
    example: "https://api.example.com/anthropic",
  },
  {
    value: "generate-content",
    label: "Google Gemini",
    example: "https://api.example.com/v1beta",
  },
];

type Saved = Omit<CustomProvider, "key">;

const NEW: Saved = { name: "", api: "chat-completions", url: "", models: [] };

/** What is saved of an address of one's own. */
export const customQuery = (id: string) => ({
  queryKey: [...catalogKeys.all, "custom", id],
  queryFn: () => ocClient.customProvider(id),
});

/** An address of one's own. The service reads its models before it saves, so
 *  a wrong address or key shows up here and not in a chat. Only an address
 *  without a list of them asks for model IDs. */
function CustomForm({
  provider,
  saved,
  onDone,
}: {
  /** Null for a new one. */
  provider: IntegrationInfo | null;
  saved: Saved;
  onDone: () => void;
}) {
  const [name, setName] = useState(saved.name);
  const [api, setApi] = useState<Api>(saved.api);
  const [url, setUrl] = useState(saved.url);
  const [key, setKey] = useState("");
  const [models, setModels] = useState(saved.models.join("\n"));
  const { isSaving, error, save, clear } = useSave(onDone);
  const lacksModels =
    error instanceof CustomProviderError && error.field === "models";
  const [asksModels, setAsksModels] = useState(saved.models.length > 0);
  if (lacksModels && !asksModels) setAsksModels(true);
  const hasKey = provider !== null && accountsOf(provider).length > 0;

  const send = async () => {
    const id =
      provider?.id ??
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
  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    clear();
  };

  return (
    <Form
      submit={provider === null ? "Connect" : "Save"}
      isReady={name.trim() !== "" && url.trim() !== ""}
      isSaving={isSaving}
      onSubmit={() => save(send)}
    >
      <Field>
        <FieldLabel htmlFor="provider-name">Name</FieldLabel>
        <Input
          id="provider-name"
          autoFocus
          autoComplete="off"
          value={name}
          onChange={(e) => change(setName)(e.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="provider-url">URL</FieldLabel>
        <Input
          id="provider-url"
          autoComplete="off"
          spellCheck={false}
          placeholder={APIS.find((a) => a.value === api)?.example}
          value={url}
          onChange={(e) => change(setUrl)(e.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="provider-api">API</FieldLabel>
        <Select
          items={APIS}
          value={api}
          onValueChange={(next) => next && setApi(next)}
        >
          <SelectTrigger id="provider-api">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {APIS.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
      <Field>
        <FieldLabel htmlFor="provider-key">API key (optional)</FieldLabel>
        <Input
          id="provider-key"
          type="password"
          autoComplete="off"
          placeholder={hasKey ? "Leave blank to keep the saved key" : undefined}
          value={key}
          onChange={(e) => change(setKey)(e.target.value)}
        />
      </Field>
      {asksModels && (
        <Field>
          <FieldLabel htmlFor="provider-models">Models</FieldLabel>
          <Textarea
            id="provider-models"
            spellCheck={false}
            placeholder="One ID per line"
            value={models}
            onChange={(e) => change(setModels)(e.target.value)}
          />
        </Field>
      )}
      {error !== null && <ErrorLine message={messageOf(error)} />}
    </Form>
  );
}

/** The form for one that exists starts from what is saved. */
function SavedCustomForm({
  provider,
  onDone,
}: {
  provider: IntegrationInfo;
  onDone: () => void;
}) {
  const { data, error } = useQuery(customQuery(provider.id));
  if (data === undefined)
    return error ? <ErrorLine message={error.message} /> : <Spinner />;
  return <CustomForm provider={provider} saved={data} onDone={onDone} />;
}

function ProviderList({ onPick }: { onPick: (step: Step) => void }) {
  const { data, error } = useQuery(integrationsQuery);
  return (
    <>
      <DialogHeader>
        <DialogTitle>Add provider</DialogTitle>
      </DialogHeader>
      <Section>
        {data === undefined && <Note>{error?.message ?? "Loading…"}</Note>}
        {addableOf(data ?? []).map((integration) => (
          <Row
            key={integration.id}
            title={nameOf(integration)}
            icon={<ProviderIcon id={integration.id} />}
            onClick={() => onPick(integration)}
          />
        ))}
        <Row
          title={CUSTOM_NAME}
          icon={<ProviderIcon id="custom" />}
          onClick={() => onPick("custom")}
        />
      </Section>
    </>
  );
}

function titleOf(step: Exclude<Step, "add">): string {
  if (step === "custom") return CUSTOM_NAME;
  const name = nameOf(step);
  if (!isConnected(step)) return `Connect ${name}`;
  return isCustom(step) ? `Change ${name}` : `Change the ${name} key`;
}

function Steps({ start, onDone }: { start: Step; onDone: () => void }) {
  const [step, setStep] = useState(start);
  if (step === "add") return <ProviderList onPick={setStep} />;
  return (
    <>
      <DialogHeader className="flex-row items-center">
        {start === "add" && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back"
            className="-my-2 -ml-1.5"
            onClick={() => setStep("add")}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <DialogTitle>{titleOf(step)}</DialogTitle>
      </DialogHeader>
      {step === "custom" ? (
        <CustomForm provider={null} saved={NEW} onDone={onDone} />
      ) : isCustom(step) ? (
        <SavedCustomForm provider={step} onDone={onDone} />
      ) : (
        <KeyForm provider={step} onDone={onDone} />
      )}
    </>
  );
}

/** `start` is the step to open at, null for closed. */
export function ProviderDialog({
  start,
  onClose,
}: {
  start: Step | null;
  onClose: () => void;
}) {
  // What it showed stays while it fades out.
  const [shown, setShown] = useState<Step>("add");
  if (start !== null && start !== shown) setShown(start);
  return (
    <Dialog
      open={start !== null}
      onOpenChange={(open) => !open && onClose()}
      // A stray click outside must not lose the pasted key.
      disablePointerDismissal
    >
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
        <Steps
          key={typeof shown === "string" ? shown : shown.id}
          start={shown}
          onDone={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}
