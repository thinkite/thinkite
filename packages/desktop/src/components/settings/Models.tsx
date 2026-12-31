import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  accountOf,
  connectedOf,
  displayName,
  envDetected,
  type IntegrationInfo,
  isCustom,
  type ModelInfo,
  newestOfFamilies,
  refOf,
} from "@thinkite/client";
import { BoxIcon, PlusIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { ErrorLine } from "@/components/ErrorLine";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { useComputer } from "@/lib/computers";
import { integrationsQuery, isVisible, modelsQuery } from "@/lib/models";
import { prefs, updatePrefs } from "@/lib/prefs";
import { nameOf } from "@/lib/provider-names";
import { invalidateCatalog } from "@/lib/query";
import { ConfirmButton, messageOf, Note, Row, Section } from "./parts";
import { customQuery, ProviderDialog, type Step } from "./ProviderDialog";
import { ProviderIcon } from "./ProviderIcon";

/** More than this need scrolling, and so a search. */
const SEARCH_NEEDS = 10;

/** Which models the picker shows, and how to change it. */
function useShown() {
  const { t } = useLingui();
  const { data: list, isFetching } = useQuery(modelsQuery(useComputer()));
  const visibility = useSelector(prefs, (p) => p.models);
  const latest = useMemo(() => newestOfFamilies(list?.models ?? []), [list]);
  const isShown = (m: ModelInfo) => isVisible(m, latest, visibility);
  const show = (m: ModelInfo, isOn: boolean) => {
    const ref = refOf(m);
    updatePrefs((p) => {
      const hidden = p.models.hidden.filter((r) => r !== ref);
      const shown = p.models.shown.filter((r) => r !== ref);
      // Only what differs from the default is kept.
      const isDefault = isVisible(m, latest, { hidden: [], shown: [] });
      return {
        ...p,
        models: {
          ...p.models,
          hidden: !isOn && isDefault ? [...hidden, ref] : hidden,
          shown: isOn && !isDefault ? [...shown, ref] : shown,
        },
      };
    });
  };
  const modelsOf = (provider: string) =>
    list?.models.filter((m) => m.providerID === provider);
  const noModels = isFetching
    ? t`Reading its models…`
    : t`Can't read its models. Check that its address can be reached.`;
  return { modelsOf, noModels, isShown, show };
}

function Connection({
  provider,
  onChange,
  onGone,
}: {
  provider: IntegrationInfo;
  onChange: () => void;
  onGone: () => void;
}) {
  const { t } = useLingui();
  const computer = useComputer();
  const { client } = computer;
  const [error, setError] = useState<string | null>(null);
  const isOwn = isCustom(provider);
  const { data: saved } = useQuery({
    ...customQuery(computer, provider.id),
    enabled: isOwn,
  });
  const env = envDetected(provider);
  const account = accountOf(provider);
  const isPlan = account?.method === "oauth";
  const loss = isPlan
    ? t`Thinkite no longer uses your ChatGPT plan.`
    : t`Its API key is removed.`;
  const rest =
    env !== null
      ? t`It stays connected through ${env}.`
      : t`Its models are no longer available.`;
  const disconnect = () => {
    setError(null);
    const work = isOwn
      ? client.removeCustomProvider(provider.id)
      : client.removeCredential(account?.id ?? "");
    work
      .then(() => {
        void invalidateCatalog(computer.id);
        onGone();
      })
      .catch((err: unknown) => setError(messageOf(err)));
  };
  return (
    <Row
      title={isOwn ? "URL" : isPlan ? t`ChatGPT plan` : t`API key`}
      description={
        isOwn ? (
          saved?.url
        ) : isPlan ? (
          <>
            {account.label} ·{" "}
            <a
              href="https://chatgpt.com/settings/usage"
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4"
            >
              <Trans>Manage usage</Trans>
            </a>
          </>
        ) : account ? (
          t`Stored on this computer`
        ) : (
          t`From the environment variable ${env}`
        )
      }
      footer={error !== null && <ErrorLine message={error} />}
    >
      {(isOwn || account) && (
        <>
          <ConfirmButton
            variant="ghost"
            confirm={{
              title: t`Disconnect ${nameOf(provider)}?`,
              description: isOwn
                ? t`Its address and stored API key are removed, and its models are no longer available.`
                : t`${loss} ${rest}`,
              action: t`Disconnect`,
              onConfirm: disconnect,
            }}
          >
            <Trans>Disconnect</Trans>
          </ConfirmButton>
          <Button size="sm" variant="outline" onClick={onChange}>
            <Trans>Change</Trans>
          </Button>
        </>
      )}
    </Row>
  );
}

function ProviderPage({
  provider,
  onChange,
  onGone,
}: {
  provider: IntegrationInfo;
  onChange: () => void;
  onGone: () => void;
}) {
  const { t } = useLingui();
  const { modelsOf, noModels, isShown, show } = useShown();
  const all = modelsOf(provider.id);
  const [query, setQuery] = useState("");
  // Those shown come first, as they were when the page opened: a switch
  // must not move its row.
  const [first] = useState(
    () => new Set((all ?? []).filter(isShown).map((m) => m.id)),
  );
  const models = (all ?? []).toSorted(
    (a, b) =>
      Number(first.has(b.id)) - Number(first.has(a.id)) ||
      displayName(a).localeCompare(displayName(b)),
  );
  const found = models.filter((m) =>
    displayName(m).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Section>
        <Connection provider={provider} onChange={onChange} onGone={onGone} />
      </Section>
      {models.length > SEARCH_NEEDS && (
        <Input
          aria-label={t`Search models`}
          placeholder={t`Search ${models.length} models`}
          className="shrink-0"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <Section title={t`Shown in the model picker`}>
        {found.map((m) => (
          <Row key={m.id} title={displayName(m)}>
            <Switch
              aria-label={t`Show ${displayName(m)}`}
              checked={isShown(m)}
              onCheckedChange={(isOn) => show(m, isOn)}
            />
          </Row>
        ))}
        {found.length === 0 && (
          <Note>{models.length === 0 ? noModels : t`No models found`}</Note>
        )}
      </Section>
    </>
  );
}

/** The connected providers; each leads to its own page, `sub`. */
export function Models({
  sub,
  onSub,
}: {
  sub: string | null;
  onSub: (sub: string | null) => void;
}) {
  const { t } = useLingui();
  const { data, error } = useQuery(integrationsQuery(useComputer()));
  const { modelsOf, noModels, isShown } = useShown();
  const [step, setStep] = useState<Step | null>(null);
  if (data === undefined)
    return error ? <ErrorLine message={error.message} /> : <Spinner />;

  const providers = connectedOf(data);
  const about = ({ id }: IntegrationInfo) => {
    const models = modelsOf(id);
    if (!models?.length) return noModels;
    const shown = models.filter(isShown).length;
    return shown === models.length
      ? plural(shown, { one: "# model", other: "# models" })
      : t`${shown} of ${models.length} models shown`;
  };
  const provider = providers.find((p) => p.id === sub);
  return (
    <>
      {provider ? (
        <ProviderPage
          provider={provider}
          onChange={() => setStep(provider)}
          onGone={() => onSub(null)}
        />
      ) : providers.length > 0 ? (
        <>
          <Section>
            {providers.map((p) => (
              <Row
                key={p.id}
                title={nameOf(p)}
                description={about(p)}
                icon={<ProviderIcon id={p.id} />}
                onClick={() => onSub(p.id)}
              />
            ))}
          </Section>
          <Button
            size="sm"
            variant="outline"
            className="self-start"
            onClick={() => setStep("add")}
          >
            <PlusIcon /> <Trans>Add provider</Trans>
          </Button>
        </>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BoxIcon />
            </EmptyMedia>
            <EmptyTitle>
              <Trans>No providers yet</Trans>
            </EmptyTitle>
            <EmptyDescription>
              <Trans>Add a model provider to start using Thinkite.</Trans>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setStep("add")}>
              <Trans>Add provider</Trans>
            </Button>
          </EmptyContent>
        </Empty>
      )}
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </>
  );
}
