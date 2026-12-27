import { Button } from "@astryxdesign/core/Button";
import { Center } from "@astryxdesign/core/Center";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { KeyRoundIcon } from "lucide-react";
import { useState } from "react";
import { updatePrefs } from "../lib/prefs";
import { ProviderDialog } from "./settings/ProviderDialog";

// The page in place of the app the first time it opens without a model to
// work with: add an API key, or look around first. Later the composer asks.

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
          <>
            <Button
              label="Skip for now"
              variant="secondary"
              onClick={() => updatePrefs((p) => ({ ...p, welcomed: true }))}
            />
            <Button
              label="Add API key"
              variant="primary"
              onClick={() => setAdding(true)}
            />
          </>
        }
      />
      <ProviderDialog
        target={adding ? "add" : null}
        onClose={() => setAdding(false)}
      />
    </Center>
  );
}
