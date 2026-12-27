import { Button } from "@astryxdesign/core/Button";
import { Center } from "@astryxdesign/core/Center";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { useQuery } from "@tanstack/react-query";
import { KeyRoundIcon } from "lucide-react";
import { useState } from "react";
import { ocClient } from "../lib/oc";
import { catalogKeys } from "../lib/query";
import { modelsQuery } from "./ModelPicker";
import { ProviderDialog } from "./settings/ProviderDialog";
import { connectedOf } from "./settings/providers-model";

// The page in place of the app while there is no model to work with: one
// button, which asks for a provider and its API key.

/**
 * Whether the user has to add a key first: no provider is connected and no
 * model came another way (settings, the environment). A connected provider
 * is enough by itself, since its models may be missing only because the
 * catalog could not be read, offline. Undefined until known; false when the
 * service cannot say, so that the app can show what is wrong.
 */
export function useNeedsKey(): boolean | undefined {
  const models = useQuery(modelsQuery);
  const providers = useQuery({
    queryKey: catalogKeys.integrations,
    queryFn: () => ocClient.listIntegrations(),
  });
  if (models.isPending || providers.isPending) return undefined;
  if (models.data === undefined || providers.data === undefined) return false;
  return (
    models.data.models.length === 0 && connectedOf(providers.data).length === 0
  );
}

export function FirstRun() {
  const [adding, setAdding] = useState(false);
  return (
    <Center height="100vh" data-window-drag>
      <EmptyState
        headingLevel={1}
        icon={<Icon icon={KeyRoundIcon} size="lg" />}
        title="Welcome to Thinkite"
        description="Add an API key from a model provider to get started."
        actions={
          <Button
            label="Add API key"
            variant="primary"
            onClick={() => setAdding(true)}
          />
        }
      />
      <ProviderDialog
        target={adding ? "add" : null}
        onClose={() => setAdding(false)}
      />
    </Center>
  );
}
