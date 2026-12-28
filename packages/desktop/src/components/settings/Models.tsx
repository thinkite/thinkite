import { useQuery } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  type IntegrationInfo,
  type ModelInfo,
  displayName,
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
import { shareProviders, useAccount } from "@/lib/account";
import { client } from "@/lib/client";
import { isVisible, useModels } from "@/lib/models";
import { prefs, updatePrefs } from "@/lib/prefs";
import {
  accountOf,
  connectedOf,
  envDetected,
  isCustom,
  nameOf,
} from "@/lib/providers";
import { invalidateCatalog } from "@/lib/query";
import { ConfirmButton, messageOf, Note, Row, Section } from "./parts";
import {
  customQuery,
  integrationsQuery,
  ProviderDialog,
  type Step,
} from "./ProviderDialog";
import { ProviderIcon } from "./ProviderIcon";

/** More than this need scrolling, and so a search. */
const SEARCH_NEEDS = 10;

/** Which models the picker shows, and how to change it. */
function useShown() {
  const list = useModels();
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
          hidden: !isOn && isDefault ? [...hidden, ref] : hidden,
          shown: isOn && !isDefault ? [...shown, ref] : shown,
        },
      };
    });
  };
  const modelsOf = (provider: string) =>
    list?.models.filter((m) => m.providerID === provider);
  return { modelsOf, isShown, show };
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
  const [error, setError] = useState<string | null>(null);
  const isOwn = isCustom(provider);
  const { data: saved } = useQuery({
    ...customQuery(provider.id),
    enabled: isOwn,
  });
  const env = envDetected(provider);
  const account = accountOf(provider);
  const isShared = Boolean(isOwn ? saved?.isShared : account?.isShared);
  const canShare =
    Boolean(useAccount()?.user) &&
    !isShared &&
    (isOwn ? saved !== undefined : account !== undefined);
  const [isSharing, setSharing] = useState(false);
  const share = () => {
    setError(null);
    setSharing(true);
    shareProviders([provider.id])
      .then(invalidateCatalog)
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setSharing(false));
  };
  const disconnect = () => {
    setError(null);
    const work = isOwn
      ? client.removeCustomProvider(provider.id)
      : client.removeCredential(account?.id ?? "");
    work
      .then(() => {
        void invalidateCatalog();
        onGone();
      })
      .catch((err: unknown) => setError(messageOf(err)));
  };
  const place = isShared ? "Shared with your devices" : "Stored on this Mac";
  return (
    <>
      <Row
        title={isOwn ? "URL" : "API key"}
        description={
          isOwn
            ? saved?.url
            : account
              ? place
              : `From the environment variable ${env}`
        }
        footer={error !== null && <ErrorLine message={error} />}
      >
        {(isOwn || account) && (
          <>
            <ConfirmButton
              variant="ghost"
              confirm={{
                title: `Disconnect ${nameOf(provider)}?`,
                description: isOwn
                  ? `Its address and stored API key are removed${isShared ? " from all your devices" : ""}, and its models are no longer available.`
                  : `Its API key is removed${isShared ? " from all your devices" : ""}. ${
                      env !== null
                        ? `It stays connected through ${env}.`
                        : "Its models are no longer available."
                    }`,
                action: "Disconnect",
                onConfirm: disconnect,
              }}
            >
              Disconnect
            </ConfirmButton>
            <Button size="sm" variant="outline" onClick={onChange}>
              Change
            </Button>
          </>
        )}
      </Row>
      {canShare && (
        <Row
          title="Only on this Mac"
          description="Your other devices can't use it."
        >
          <Button
            size="sm"
            variant="outline"
            disabled={isSharing}
            onClick={share}
          >
            {isSharing && <Spinner />}
            Share
          </Button>
        </Row>
      )}
      {isOwn && isShared && <Row title="Shared with your devices" />}
    </>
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
  const { modelsOf, isShown, show } = useShown();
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
          aria-label="Search models"
          placeholder={`Search ${models.length} models`}
          className="shrink-0"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <Section title="Shown in the model picker">
        {found.map((m) => (
          <Row key={m.id} title={displayName(m)}>
            <Switch
              aria-label={`Show ${displayName(m)}`}
              checked={isShown(m)}
              onCheckedChange={(isOn) => show(m, isOn)}
            />
          </Row>
        ))}
        {found.length === 0 && (
          <Note>
            {models.length === 0 ? "Reading its models…" : "No models found"}
          </Note>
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
  const { data, error } = useQuery(integrationsQuery);
  const { modelsOf, isShown } = useShown();
  const [step, setStep] = useState<Step | null>(null);
  if (data === undefined)
    return error ? <ErrorLine message={error.message} /> : <Spinner />;

  const providers = connectedOf(data);
  const about = ({ id }: IntegrationInfo) => {
    const models = modelsOf(id) ?? [];
    if (models.length === 0) return "Reading its models…";
    const shown = models.filter(isShown).length;
    return shown === models.length
      ? `${shown} ${shown === 1 ? "model" : "models"}`
      : `${shown} of ${models.length} models shown`;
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
            <PlusIcon /> Add provider
          </Button>
        </>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BoxIcon />
            </EmptyMedia>
            <EmptyTitle>No providers yet</EmptyTitle>
            <EmptyDescription>
              Add a model provider to start using Thinkite.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setStep("add")}>Add provider</Button>
          </EmptyContent>
        </Empty>
      )}
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </>
  );
}
