import { useQuery } from "@tanstack/react-query";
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
import { signInOpen, useAccount } from "@/lib/account";
import { updatePrefs } from "@/lib/prefs";
import { addableOf, nameOf } from "@/lib/providers";
import {
  CUSTOM_NAME,
  integrationsQuery,
  ProviderDialog,
  type Step,
} from "./settings/ProviderDialog";
import { ProviderIcon } from "./settings/ProviderIcon";
import { SignInDialog } from "./settings/SignInDialog";
import { ThinkiteMark } from "./ThinkiteMark";

/** Whoever uses Thinkite elsewhere has their keys in the account. */
function OtherDevice() {
  // Signed in, and there are no keys in the account either.
  if (useAccount()?.user) return null;
  return (
    <Button variant="outline" onClick={() => signInOpen.set("email")}>
      Use the API keys of my account
    </Button>
  );
}

/** In place of the app the first time it opens without a model to work with:
 *  connect a provider, or look around first. Later the composer asks. */
export function Onboarding() {
  const { data } = useQuery(integrationsQuery);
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
        <div className="flex flex-col items-center gap-2">
          <OtherDevice />
          <Button
            variant="ghost"
            onClick={() => updatePrefs((p) => ({ ...p, welcomed: true }))}
          >
            Skip for now
          </Button>
        </div>
      </div>
      <SignInDialog />
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </main>
  );
}
