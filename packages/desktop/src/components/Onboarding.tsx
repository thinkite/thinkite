import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { addableOf } from "@thinkite/client";
import { type ReactNode, useState } from "react";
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
import { signInOpen } from "@/lib/account";
import { useComputer } from "@/lib/computers";
import { integrationsQuery } from "@/lib/models";
import { updatePrefs } from "@/lib/prefs";
import { CUSTOM_NAME, nameOf } from "@/lib/provider-names";
import { ProviderDialog, type Step } from "./settings/ProviderDialog";
import { ProviderIcon } from "./settings/ProviderIcon";
import { ThinkiteMark } from "./ThinkiteMark";

function Page({
  title,
  description,
  onSkip,
  children,
}: {
  title: string;
  description: string;
  onSkip: () => void;
  children: ReactNode;
}) {
  return (
    <main className="flex h-svh flex-col overflow-y-auto">
      <div className="h-12 shrink-0" data-window-drag />
      {/* In the middle if it fits, else it scrolls from its top. */}
      <div className="m-auto flex w-full flex-col items-center gap-8 px-6 pb-14">
        <EmptyHeader className="text-center">
          <EmptyMedia>
            <ThinkiteMark className="size-12" />
          </EmptyMedia>
          <EmptyTitle className="text-2xl">{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        <div className="flex w-full flex-col items-center gap-4">
          {children}
          <Button variant="ghost" onClick={onSkip}>
            <Trans>Skip for now</Trans>
          </Button>
        </div>
      </div>
    </main>
  );
}

/** In place of the app the first time it opens without a model to work with:
 *  connect a provider, or look around first. Later the composer asks. */
export function ModelPage() {
  const { t } = useLingui();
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
    <Page
      title={t`Welcome to Thinkite`}
      description={t`Connect a model provider to start.`}
      onSkip={() => updatePrefs((p) => ({ ...p, welcomed: true }))}
    >
      <ItemGroup className="grid max-w-xl sm:grid-cols-2">
        {addableOf(data ?? []).map((i) => choice(i.id, nameOf(i), i))}
        {choice("custom", t(CUSTOM_NAME), "custom")}
      </ItemGroup>
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </Page>
  );
}

/** After it, once, without an account. Later Settings › Devices has the button. */
export function SignInPage() {
  const { t } = useLingui();
  return (
    <Page
      title={t`Use Thinkite on all your devices`}
      description={t`Pick up your chats on your phone or another computer.`}
      onSkip={() => updatePrefs((p) => ({ ...p, offeredSignIn: true }))}
    >
      <Button size="lg" onClick={() => signInOpen.set(true)}>
        <Trans>Sign in</Trans>
      </Button>
    </Page>
  );
}
