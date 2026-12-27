import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { IntegrationInfo } from "@thinkite/oc-client";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { ocClient } from "../../lib/oc";
import { catalogKeys } from "../../lib/query";
import { Note, Section, useLoad } from "./parts";
import { ProviderDialog } from "./ProviderDialog";
import {
  connectedOf,
  loginProblem,
  nameOf,
  sourceLabel,
} from "./providers-model";

// Settings › Providers: the providers configured now, each with Edit (a new
// API key, or delete it), and "Add API key". Browser sign-ins (OpenAI's,
// Copilot's) are left to opencode's own clients; accounts made there still
// list here and can be replaced with a key or deleted. Everything reads the
// service's integration list again whenever the bus says providers,
// accounts or models changed (the catalog queries, lib/query).

export function Providers() {
  const { data, error } = useLoad(catalogKeys.integrations, () =>
    ocClient.listIntegrations(),
  );
  const [editing, setEditing] = useState<IntegrationInfo | "add" | null>(null);
  const connected = connectedOf(data ?? []);

  return (
    <>
      <Section title="Configured providers">
        {error && data === null ? (
          <Note text={error} />
        ) : data === null ? (
          <Note text="Loading…" />
        ) : connected.length === 0 ? (
          <Note text="No providers yet. Add one below to use its models." />
        ) : (
          connected.map((integration) => {
            const problem = loginProblem(integration);
            return (
              <div key={integration.id} className="flex flex-col">
                <div className="flex min-h-12 items-center gap-2 px-4 py-2.5">
                  <Text size="sm">{nameOf(integration)}</Text>
                  {problem !== null ? (
                    <StatusDot variant="error" label="Needs sign-in" />
                  ) : (
                    <StatusDot variant="success" label="Configured" />
                  )}
                  <Badge label={sourceLabel(integration)} />
                  <span className="flex-1" />
                  <Button
                    label="Edit"
                    variant="secondary"
                    size="sm"
                    aria-label={`Edit ${nameOf(integration)}`}
                    onClick={() => setEditing(integration)}
                  />
                </div>
                {problem !== null ? (
                  <div className="px-4 pb-2.5">
                    <Text size="sm" color="secondary">
                      {problem}
                    </Text>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </Section>
      <div>
        <Button
          label="Add API key"
          variant="secondary"
          size="sm"
          icon={<Icon icon={PlusIcon} size="sm" />}
          isDisabled={data === null}
          onClick={() => setEditing("add")}
        />
      </div>
      <ProviderDialog target={editing} onClose={() => setEditing(null)} />
    </>
  );
}
