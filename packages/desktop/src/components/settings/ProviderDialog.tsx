import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { HStack } from "@astryxdesign/core/HStack";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { Link } from "@astryxdesign/core/Link";
import { Selector } from "@astryxdesign/core/Selector";
import { StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import type { FormAnswer, IntegrationInfo } from "@thinkite/oc-client";
import { useState } from "react";
import { ocClient } from "../../lib/oc";
import { catalogKeys, invalidateCatalog } from "../../lib/query";
import { type Field, FormFields, initialAnswer } from "../FormFields";
import { useLoad } from "./parts";
import {
  accountsOf,
  addableOf,
  envDetected,
  externalMethod,
  keyMethod,
  keysPage,
  loginProblem,
  nameOf,
} from "./providers-model";

// The dialog that adds a provider (pick one, paste its API key) or changes
// a connected one (a new key, or delete it). The first page opens it and so
// does Settings › Providers. A provider with a login of its own outside
// opencode (Claude Agent) connects with a button instead.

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
  return "Paste your API key";
}

function ProviderForm({
  integration,
  onDone,
}: {
  integration: IntegrationInfo | null;
  onDone: () => void;
}) {
  const { data } = useLoad(catalogKeys.integrations, () =>
    ocClient.listIntegrations(),
  );
  const addable = addableOf(data ?? []);
  const showToast = useToast();
  // Held whole: connecting a login moves it out of `addable` mid-check.
  const [picked, setPicked] = useState<IntegrationInfo | null>(null);
  const target = integration ?? picked ?? undefined;
  const method = target ? keyMethod(target) : undefined;
  const external = target ? externalMethod(target) : null;
  const fields = (method?.form ?? []) as Field[];
  const [key, setKey] = useState("");
  const [answer, setAnswer] = useState<FormAnswer>(() => initialAnswer(fields));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const accounts = target ? accountsOf(target) : [];

  const pick = (id: string) => {
    const next = addable.find((i) => i.id === id);
    setPicked(next ?? null);
    setAnswer(
      next ? initialAnswer((keyMethod(next).form ?? []) as Field[]) : {},
    );
    setError(null);
  };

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
        if (integration === null) {
          onDone();
          return;
        }
        setError(messageOf(err));
        setBusy(false);
      });
  };

  const save = () => {
    if (busy || target === undefined) return;
    if (external !== null) {
      connect(nameOf(target), target.id, external.id);
      return;
    }
    const value = key.trim();
    if (value === "") {
      // Nothing new: an edit keeps what is stored.
      if (integration !== null) {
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
    if (target === undefined) return;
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

  const detected = target ? envDetected(target) : null;
  const name = target ? nameOf(target) : "";
  const page = target ? keysPage(target) : null;
  const status =
    error === null ? undefined : { type: "error" as const, message: error };

  return (
    <>
      <Layout
        header={
          <DialogHeader
            title={integration === null ? "Add API key" : name}
            onOpenChange={onDone}
          />
        }
        content={
          <LayoutContent>
            <FormLayout>
              {integration === null ? (
                <Selector
                  label="Provider"
                  placeholder="Choose a provider"
                  options={addable.map((i) => ({
                    value: i.id,
                    label: nameOf(i),
                  }))}
                  isLoading={data === null}
                  {...(picked !== null ? { value: picked.id } : {})}
                  onChange={pick}
                />
              ) : null}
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
                <TextInput
                  type="password"
                  label={method?.label ?? "API key"}
                  placeholder={placeholderOf(target)}
                  htmlName="apiKey"
                  autoComplete="off"
                  value={key}
                  onChange={(next) => {
                    setKey(next);
                    setError(null);
                  }}
                  onEnter={save}
                  status={status}
                />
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
              {integration !== null && accounts.length > 0 ? (
                <Button
                  label="Delete"
                  variant="ghost"
                  isDisabled={busy}
                  onClick={() => setConfirmDelete(true)}
                />
              ) : null}
              <StackItem size="fill">{null}</StackItem>
              <Button
                label="Cancel"
                variant="secondary"
                isDisabled={busy}
                onClick={onDone}
              />
              <Button
                label={
                  external === null
                    ? "Save"
                    : accounts.length > 0
                      ? "Check again"
                      : "Connect"
                }
                variant="primary"
                isLoading={busy}
                isDisabled={target === undefined}
                onClick={save}
              />
            </HStack>
          </LayoutFooter>
        }
      />
      {target !== undefined ? (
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
      ) : null}
    </>
  );
}

/** `target` is the provider to change, "add" for a new one, null for closed. */
export function ProviderDialog({
  target,
  onClose,
}: {
  target: IntegrationInfo | "add" | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      isOpen={target !== null}
      onOpenChange={onClose}
      width={420}
      // A stray click outside must not lose the pasted key.
      purpose="form"
    >
      {target !== null ? (
        <ProviderForm
          integration={target === "add" ? null : target}
          onDone={onClose}
        />
      ) : null}
    </Dialog>
  );
}
