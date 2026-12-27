import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { IntegrationInfo } from "@thinkite/oc-client";
import { type ReactNode, useState } from "react";
import { ocClient } from "../../lib/oc";
import { catalogKeys } from "../../lib/query";
import { Note, Section, useLoad } from "./parts";
import { ProviderDialog, type Step } from "./ProviderDialog";
import { ProviderIcon } from "./ProviderIcon";
import {
  aboutOf,
  addableOf,
  connectedOf,
  loginProblem,
  nameOf,
  sourceLabel,
} from "./providers-model";

// Settings › Providers, after opencode's: the connected providers, each with
// Edit (a new API key, or delete it), then those one can connect. Browser
// sign-ins (OpenAI's, Copilot's) are left to opencode's own clients; accounts
// made there still list here and can be replaced with a key or deleted.
// Everything reads the service's integration list again whenever the bus says
// providers, accounts or models changed (the catalog queries, lib/query).

function ProviderRow({
  id,
  name,
  about,
  badges,
  action,
  onClick,
}: {
  id: string;
  name: string;
  about?: string | null;
  badges?: ReactNode;
  action: string;
  onClick: () => void;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 px-4 py-2.5">
      <ProviderIcon id={id} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex flex-wrap items-center gap-x-2">
          <Text size="sm">{name}</Text>
          {badges}
        </span>
        {about ? (
          <Text size="sm" color="secondary" maxLines={1}>
            {about}
          </Text>
        ) : null}
      </div>
      <Button
        label={action}
        variant="secondary"
        size="sm"
        aria-label={`${action} ${name}`}
        onClick={onClick}
      />
    </div>
  );
}

export function Providers() {
  const { data, error } = useLoad(catalogKeys.integrations, () =>
    ocClient.listIntegrations(),
  );
  const [step, setStep] = useState<Step | null>(null);
  const connected = connectedOf(data ?? []);

  const connectedRow = (integration: IntegrationInfo) => {
    const problem = loginProblem(integration);
    return (
      <ProviderRow
        key={integration.id}
        id={integration.id}
        name={nameOf(integration)}
        about={problem}
        badges={
          <>
            {problem !== null ? (
              <StatusDot variant="error" label="Needs sign-in" />
            ) : null}
            <Badge label={sourceLabel(integration)} />
          </>
        }
        action="Edit"
        onClick={() => setStep(integration)}
      />
    );
  };

  return (
    <>
      {data === null ? (
        <Section title="Providers">
          <Note text={error ?? "Loading…"} />
        </Section>
      ) : (
        <>
          {connected.length > 0 ? (
            <Section title="Connected">{connected.map(connectedRow)}</Section>
          ) : null}
          <Section title="Available">
            {addableOf(data).map((integration) => (
              <ProviderRow
                key={integration.id}
                id={integration.id}
                name={nameOf(integration)}
                about={aboutOf(integration)}
                action="Connect"
                onClick={() => setStep(integration)}
              />
            ))}
            <ProviderRow
              id="custom"
              name="Compatible endpoint"
              about="A relay, a local server or any other address"
              action="Connect"
              onClick={() => setStep("custom")}
            />
          </Section>
        </>
      )}
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </>
  );
}
