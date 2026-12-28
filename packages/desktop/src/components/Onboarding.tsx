import { useQuery } from "@tanstack/react-query";
import { addableOf, CUSTOM_NAME, nameOf } from "@thinkite/client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Item,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { useComputer } from "@/lib/computers";
import { integrationsQuery } from "@/lib/models";
import { updatePrefs } from "@/lib/prefs";
import { ProviderDialog, type Step } from "./settings/ProviderDialog";
import { ProviderIcon } from "./settings/ProviderIcon";
import { ThinkiteMark } from "./ThinkiteMark";

/** In place of the app the first time it opens without a model to work with:
 *  connect a provider, or look around first. Later the composer asks. */
export function Onboarding() {
  const { data } = useQuery(integrationsQuery(useComputer()));
  const [step, setStep] = useState<Step | null>(null);
  const choice = (id: string, name: string, start: Step) => (
    <div key={id} role="listitem">
      <Item
        variant="outline"
        size="sm"
        render={<button type="button" onClick={() => setStep(start)} />}
        className="text-left hover:bg-muted"
      >
        <ItemMedia variant="icon">
          <ProviderIcon id={id} />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{name}</ItemTitle>
        </ItemContent>
      </Item>
    </div>
  );
  return (
    <main className="flex h-svh flex-col overflow-y-auto">
      <div className="h-12 shrink-0" data-window-drag />
      {/* In the middle if it fits, else it scrolls from its top. */}
      <div className="m-auto flex w-full flex-col items-center gap-8 px-6 pb-14">
        <EmptyHeader className="text-center">
          <EmptyMedia>
            <ThinkiteMark className="size-12" />
          </EmptyMedia>
          <EmptyTitle className="text-2xl">Welcome to Thinkite</EmptyTitle>
          <EmptyDescription>
            Connect a model provider to start.
          </EmptyDescription>
        </EmptyHeader>
        <ItemGroup className="grid max-w-xl sm:grid-cols-2">
          {addableOf(data ?? []).map((i) => choice(i.id, nameOf(i), i))}
          {choice("custom", CUSTOM_NAME, "custom")}
        </ItemGroup>
        <Button
          variant="ghost"
          onClick={() => updatePrefs((p) => ({ ...p, welcomed: true }))}
        >
          Skip for now
        </Button>
      </div>
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </main>
  );
}
