import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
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

function Page({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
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
        {children}
      </div>
    </main>
  );
}

/** Whoever uses Thinkite elsewhere has their keys in the account, and needs
 *  nothing else. */
function SignIn({ onSkip }: { onSkip: () => void }) {
  return (
    <Page
      title="Welcome to Thinkite"
      description="Sign in to use the API keys in your account, and to work on this Mac from your phone."
    >
      <div className="flex w-full max-w-xs flex-col gap-2">
        <Button onClick={() => signInOpen.set(true)}>Sign in</Button>
        <Button variant="ghost" onClick={onSkip}>
          Continue without an account
        </Button>
      </div>
    </Page>
  );
}

function AddProvider({ onBack }: { onBack: () => void }) {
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
    <Page
      title="Connect a model provider"
      description="Its API key stays on this Mac."
    >
      <ItemGroup className="grid max-w-xl sm:grid-cols-2">
        {addableOf(data ?? []).map((i) => choice(i.id, nameOf(i), i))}
        {choice("custom", CUSTOM_NAME, "custom")}
      </ItemGroup>
      <div className="flex gap-2">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button variant="ghost" onClick={finish}>
          Skip for now
        </Button>
      </div>
      <ProviderDialog start={step} onClose={() => setStep(null)} />
    </Page>
  );
}

const finish = () => updatePrefs((p) => ({ ...p, welcomed: true }));

/** In place of the app the first time it opens without a model to work with:
 *  sign in, or else connect a provider. Both can wait: Settings has them, and
 *  the composer asks for a provider. */
export function Onboarding() {
  const isSignedIn = Boolean(useAccount()?.user);
  const [isSkipped, setSkipped] = useState(false);
  useEffect(() => {
    if (isSignedIn) finish();
  }, [isSignedIn]);
  return (
    <>
      {isSkipped ? (
        <AddProvider onBack={() => setSkipped(false)} />
      ) : (
        <SignIn onSkip={() => setSkipped(true)} />
      )}
      <SignInDialog />
    </>
  );
}
