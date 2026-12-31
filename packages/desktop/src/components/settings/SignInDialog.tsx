import { Trans, useLingui } from "@lingui/react/macro";
import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  CodeForm,
  EmailForm,
  type Provider,
  ProviderButtons,
} from "@/components/SignInForms";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  type AccountStatus,
  accountKeys,
  browserSignIn,
  rereadAccount,
  sendCode,
  signIn,
  signInOpen,
  useAccount,
} from "@/lib/account";
import { useBrowserLogin } from "@/lib/browser-login";
import { queryClient } from "@/lib/query";

function Header({
  title,
  onBack,
  children,
}: {
  title: string;
  onBack?: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <DialogHeader>
      <div className="flex items-center gap-2">
        {onBack && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Back`}
            className="-my-2 -ml-1.5"
            onClick={onBack}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <DialogTitle>{title}</DialogTitle>
      </div>
      <DialogDescription>{children}</DialogDescription>
    </DialogHeader>
  );
}

function OtherWays() {
  const { t } = useLingui();
  const [provider, setProvider] = useState<Provider | null>(null);
  const { isStarting, isWaiting, error, start } = useBrowserLogin({
    ...browserSignIn,
    onDone: () => void rereadAccount().then(() => signInOpen.set(false)),
  });
  return (
    <ProviderButtons
      busy={isStarting || isWaiting ? provider : null}
      note={isWaiting ? t`Finish in your browser.` : undefined}
      // The page in the browser says more.
      error={error && t`Couldn't sign in. Try again.`}
      onClick={(next) => {
        setProvider(next);
        start(next);
      }}
    />
  );
}

/** Gone with the dialog, so it opens on the first step. */
function Steps() {
  const { t } = useLingui();
  // Still there on the way back from the code.
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  if (sentTo === null) {
    return (
      <>
        <Header title={t`Sign in to Thinkite`}>
          <Trans>Use the same account on your other devices.</Trans>
        </Header>
        <EmailForm
          email={email}
          onChange={setEmail}
          send={async (address) => {
            await sendCode(address);
            setSentTo(address);
          }}
        >
          <OtherWays />
        </EmailForm>
      </>
    );
  }
  return (
    <>
      <Header title={t`Check your email`} onBack={() => setSentTo(null)}>
        <Trans>Enter the 6-digit code sent to {sentTo}.</Trans>
      </Header>
      <CodeForm
        send={() => sendCode(sentTo)}
        signIn={async (code) => {
          await signIn(sentTo, code);
          signInOpen.set(false);
        }}
      />
    </>
  );
}

export function SignInDialog() {
  const open = useSelector(signInOpen);
  const isSignedIn = Boolean(useAccount()?.user);
  useEffect(() => {
    // The user hears of other sign-ins to their account.
    if (isSignedIn)
      void fetch("/api/notifications", { method: "POST" }).catch(() => {});
  }, [isSignedIn]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => signInOpen.set(next)}
      // While the user looks for the code, a stray click outside must not
      // lose this step.
      disablePointerDismissal
    >
      <DialogContent
        className="sm:max-w-sm"
        // The button that opened it is gone once signed in, and the focus
        // would go behind Settings. It goes to Settings itself.
        finalFocus={() => {
          const status = queryClient.getQueryData<AccountStatus>(
            accountKeys.status,
          );
          if (!status?.user) return true;
          document.getElementById("settings")?.focus();
          return false;
        }}
      >
        <Steps />
      </DialogContent>
    </Dialog>
  );
}
