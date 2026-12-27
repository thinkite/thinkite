import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { List, ListItem } from "@astryxdesign/core/List";
import { StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import type { FormAnswer, IntegrationInfo } from "@thinkite/oc-client";
import { type ReactNode, useState } from "react";
import { ocClient } from "../../lib/oc";
import { catalogKeys, invalidateCatalog } from "../../lib/query";
import { type Field, FormFields, initialAnswer } from "../FormFields";
import { CustomProviderForm } from "./CustomProviderForm";
import { useFirstField, useLoad } from "./parts";
import { ProviderIcon } from "./ProviderIcon";
import {
  accountsOf,
  addableOf,
  connectedOf,
  envDetected,
  externalMethod,
  isConnected,
  isCustom,
  keyMethod,
  keysPage,
  loginProblem,
  nameOf,
  sourceLabel,
} from "./providers-model";
import { StepHeader } from "./StepHeader";

// The dialog that connects a provider, in the two steps of opencode's: a list
// with the providers' marks, then the API key of the one picked. The last
// choice is any other address with a compatible API (CustomProviderForm). A
// connected provider opens at its second step, to change its key or delete
// it. The first page, the composer and Settings › Providers all open it. A
// provider with a login of its own outside opencode (Claude Agent) connects
// with a button instead of a key.

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

const refresh = () => void invalidateCatalog();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const integrationOf = async (id: string) =>
  (await ocClient.listIntegrations()).find((i) => i.id === id);

/**
 * Connect a provider through its login outside opencode; rejects with what
 * is wrong with that login. Connecting only records the choice and starts
 * the service's check, which can take a minute (30 s for the program to
 * start, 30 more to read its models). The models show up before a problem
 * does, so a problem is looked for once more after them.
 */
async function connectLogin(integrationID: string, methodID: string) {
  const before = await integrationOf(integrationID);
  await ocClient.connectExternal(integrationID, methodID);
  // Each connect saves a new credential; this one replaces the others.
  await Promise.all(
    (before ? accountsOf(before) : []).map((a) =>
      ocClient.removeCredential(a.id),
    ),
  );
  const problem = async () => {
    const current = await integrationOf(integrationID);
    return current ? loginProblem(current) : null;
  };
  const deadline = Date.now() + 65_000;
  while (Date.now() < deadline) {
    const found = await problem();
    if (found !== null) throw new Error(found);
    const models = await ocClient.listModels();
    if (models.some((m) => m.providerID === integrationID)) {
      await sleep(1_000);
      const late = await problem();
      if (late !== null) throw new Error(late);
      return;
    }
    await sleep(500);
  }
  throw new Error("The login check timed out. Try again.");
}

/** Where the key comes from when the field stays empty. */
function placeholderOf(integration: IntegrationInfo | undefined): string {
  if (integration !== undefined) {
    if (accountsOf(integration).length > 0)
      return "Leave blank to keep the saved key";
    const detected = envDetected(integration);
    if (detected !== null) return `Leave blank to use ${detected}`;
  }
  return "API key";
}

function ProviderList({
  onPick,
  onDone,
}: {
  onPick: (step: Step) => void;
  onDone: () => void;
}) {
  const { data, error } = useLoad(catalogKeys.integrations, () =>
    ocClient.listIntegrations(),
  );
  const connected = connectedOf(data ?? []);
  const row = (i: IntegrationInfo, badge?: ReactNode) => (
    <ListItem
      key={i.id}
      label={nameOf(i)}
      startContent={<ProviderIcon id={i.id} />}
      endContent={badge}
      onClick={() => onPick(i)}
    />
  );
  return (
    <Layout
      header={
        <DialogHeader
          title="Connect a provider"
          subtitle="Use its models in Thinkite with your API key."
          onOpenChange={onDone}
        />
      }
      content={
        <LayoutContent>
          {data === null ? (
            error !== null ? (
              <Banner status="error" title={error} />
            ) : null
          ) : (
            <div className="flex flex-col gap-4">
              {connected.length > 0 ? (
                <List header="Connected" density="compact">
                  {connected.map((i) =>
                    row(i, <Badge label={sourceLabel(i)} />),
                  )}
                </List>
              ) : null}
              <List
                density="compact"
                {...(connected.length > 0 ? { header: "Providers" } : {})}
              >
                {addableOf(data).map((i) => row(i))}
                <ListItem
                  label="Compatible endpoint"
                  description="A relay, a local server or any other address"
                  startContent={<ProviderIcon id="custom" />}
                  onClick={() => onPick("custom")}
                />
              </List>
            </div>
          )}
        </LayoutContent>
      }
    />
  );
}

/** The API key of one provider: a new one, or in place of the one it has. */
function KeyForm({
  integration: target,
  onBack,
  onDone,
}: {
  integration: IntegrationInfo;
  onBack: (() => void) | undefined;
  onDone: () => void;
}) {
  const showToast = useToast();
  const isEdit = isConnected(target);
  const method = keyMethod(target);
  const external = externalMethod(target);
  const fields = (method.form ?? []) as Field[];
  const [key, setKey] = useState("");
  const [answer, setAnswer] = useState<FormAnswer>(() => initialAnswer(fields));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const first = useFirstField();
  const accounts = accountsOf(target);

  const connect = (name: string, integrationID: string, methodID: string) => {
    setBusy(true);
    setError(null);
    connectLogin(integrationID, methodID)
      .then(() => {
        refresh();
        showToast({ body: `Connected ${name}.`, isAutoHide: true });
        onDone();
      })
      .catch((err: unknown) => {
        refresh();
        // A new login is in the list now, showing the problem; Edit retries.
        if (!isEdit) {
          onDone();
          return;
        }
        setError(messageOf(err));
        setBusy(false);
      });
  };

  const save = () => {
    if (busy) return;
    if (external !== null) {
      connect(nameOf(target), target.id, external.id);
      return;
    }
    const value = key.trim();
    if (value === "") {
      // Nothing new: an edit keeps what is stored.
      if (isEdit) {
        onDone();
        return;
      }
      setError("Enter an API key.");
      return;
    }
    setBusy(true);
    setError(null);
    const previous = accounts.map((a) => a.id);
    ocClient
      .connectKey(
        target.id,
        value,
        fields.length > 0 ? answer : undefined,
        // A replaced key keeps its name.
        accounts[0]?.label,
      )
      // The new key is the active credential now; drop the ones it replaces.
      .then(() =>
        Promise.all(previous.map((id) => ocClient.removeCredential(id))),
      )
      .then(() => {
        refresh();
        showToast({ body: `Saved ${nameOf(target)}.`, isAutoHide: true });
        onDone();
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        setBusy(false);
      });
  };

  const remove = () => {
    setBusy(true);
    return Promise.all(accounts.map((a) => ocClient.removeCredential(a.id)))
      .then(() => {
        refresh();
        showToast({ body: `Deleted ${nameOf(target)}.`, isAutoHide: true });
        setConfirmDelete(false);
        onDone();
      })
      .catch((err: unknown) => {
        setError(messageOf(err));
        setBusy(false);
      });
  };

  const detected = envDetected(target);
  const name = nameOf(target);
  const page = keysPage(target);
  const status =
    error === null ? undefined : { type: "error" as const, message: error };

  return (
    <>
      <Layout
        header={
          <StepHeader
            id={target.id}
            name={name}
            onBack={onBack}
            onDone={onDone}
          />
        }
        content={
          <LayoutContent>
            <FormLayout>
              {external !== null ? (
                <>
                  <Text size="sm" color="secondary">
                    Uses {external.label}, not an API key. Sign in on this Mac
                    first, then connect.
                  </Text>
                  {error !== null ? (
                    <Banner status="error" title={error} />
                  ) : null}
                </>
              ) : (
                <>
                  <Text size="sm" color="secondary">
                    {`Enter your ${name} API key to use its models in Thinkite.`}
                  </Text>
                  <TextInput
                    ref={first}
                    type="password"
                    label={method.label ?? `${name} API key`}
                    placeholder={placeholderOf(target)}
                    htmlName="apiKey"
                    autoComplete="off"
                    hasAutoFocus
                    value={key}
                    onChange={(next) => {
                      setKey(next);
                      setError(null);
                    }}
                    onEnter={save}
                    status={status}
                  />
                </>
              )}
              {fields.length > 0 ? (
                <FormFields
                  fields={fields}
                  answer={answer}
                  onChange={setAnswer}
                />
              ) : null}
              {page !== null ? (
                <Link href={page} isExternalLink>
                  {`Get a key from ${name}`}
                </Link>
              ) : null}
            </FormLayout>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2}>
              {accounts.length > 0 ? (
                <Button
                  label="Delete"
                  variant="ghost"
                  isDisabled={busy}
                  onClick={() => setConfirmDelete(true)}
                />
              ) : null}
              <StackItem size="fill">{null}</StackItem>
              <Button
                label={
                  external === null
                    ? isEdit
                      ? "Save"
                      : "Continue"
                    : accounts.length > 0
                      ? "Check again"
                      : "Connect"
                }
                variant="primary"
                isLoading={busy}
                onClick={save}
              />
            </HStack>
          </LayoutFooter>
        }
      />
      <AlertDialog
        isOpen={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${name}?`}
        description={
          external !== null
            ? "Its models are no longer available. The login itself stays as it is."
            : detected !== null
              ? `Its stored API key is removed. ${name} stays connected through ${detected}.`
              : "Its stored API key is removed, and its models are no longer available."
        }
        actionLabel={`Delete ${name}`}
        isActionLoading={busy}
        onAction={remove}
      />
    </>
  );
}

/** The list, one provider of it, or an address of one's own. */
export type Step = "add" | "custom" | IntegrationInfo;

function Steps({ start, onDone }: { start: Step; onDone: () => void }) {
  const [step, setStep] = useState(start);
  const back = start === "add" ? () => setStep("add") : undefined;
  if (step === "add") return <ProviderList onPick={setStep} onDone={onDone} />;
  if (step === "custom" || isCustom(step))
    return (
      <CustomProviderForm
        integration={step === "custom" ? null : step}
        onBack={back}
        onDone={onDone}
      />
    );
  return <KeyForm integration={step} onBack={back} onDone={onDone} />;
}

/** `start` is the step to open at, null for closed. */
export function ProviderDialog({
  start,
  onClose,
}: {
  start: Step | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      isOpen={start !== null}
      onOpenChange={onClose}
      width={480}
      // A stray click outside must not lose the pasted key.
      purpose="form"
    >
      {start !== null ? <Steps start={start} onDone={onClose} /> : null}
    </Dialog>
  );
}
