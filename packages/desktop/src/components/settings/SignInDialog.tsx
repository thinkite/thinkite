import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, type ReactNode, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CodeForm, EmailForm, useRequest } from "@/components/SignInForms";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import {
  type AccountStatus,
  accountKeys,
  checkAccount,
  newJoinCode,
  sendCode,
  signIn,
  signInOpen,
  signOut,
  startOver,
  useAccount,
} from "@/lib/account";
import { openSettings } from "@/lib/prefs";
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
  return (
    <DialogHeader>
      <div className="flex items-center gap-2">
        {onBack && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back"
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

/** The last step: another device has to let this Mac in. */
function Join() {
  // The server hears of it, and this asks the server.
  const sharing = useAccount(1_000)?.sharing;
  const { isBusy, error, run } = useRequest();
  const [isStartingOver, setStartingOver] = useState(false);
  // It may be over because another device signed this Mac out.
  useEffect(() => () => void checkAccount().catch(() => {}), []);
  const code = sharing?.code;
  return (
    <>
      <Header title="Enter this code on another device">
        Open Thinkite on your phone or another computer that is signed in. This
        Mac then uses the API keys of your account. Its own are off until you
        sign out.
      </Header>
      <FieldGroup>
        {code ? (
          <div className="rounded-2xl bg-muted py-4 text-center font-mono text-2xl tracking-wider">
            {code.slice(0, 3)} {code.slice(3)}
          </div>
        ) : (
          <Button disabled={isBusy} onClick={() => void run(newJoinCode)}>
            {isBusy && <Spinner />}
            Get a new code
          </Button>
        )}
        <Field data-invalid={error !== null}>
          <FieldError>{error}</FieldError>
          <Button
            variant="ghost"
            disabled={isBusy}
            onClick={() => setStartingOver(true)}
          >
            I don't have another device
          </Button>
        </Field>
      </FieldGroup>
      <ConfirmDialog
        open={isStartingOver}
        onOpenChange={setStartingOver}
        title="Start over with this Mac?"
        description="The API keys in your account are replaced by those of this Mac. Your other devices keep the keys they have now, and need a code from this Mac to share keys again."
        action="Start over"
        onConfirm={() => void run(startOver)}
      />
    </>
  );
}

/** Gone with the dialog, so it opens on the first step. */
function Steps() {
  // Still there on the way back from the code.
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  if (sentTo === null) {
    return (
      <>
        <Header title="Sign in to Thinkite">
          Use the same account on your phone to reach this Mac from it.
        </Header>
        <EmailForm
          email={email}
          onChange={setEmail}
          send={async (address) => {
            await sendCode(address);
            setSentTo(address);
          }}
        />
      </>
    );
  }
  return (
    <>
      <Header title="Check your email" onBack={() => setSentTo(null)}>
        Enter the 6-digit code sent to {sentTo}.
      </Header>
      <CodeForm
        send={() => sendCode(sentTo)}
        signIn={async (code) => {
          const status = await signIn(sentTo, code);
          signInOpen.set(false);
          // Signing in changes nothing by itself: what it is for, the remote
          // control switch, is on that page.
          if (!status.remoteControl.enabled) openSettings("account");
        }}
      />
    </>
  );
}

export function SignInDialog() {
  const wanted = useSelector(signInOpen);
  // Without that step nobody is signed in, also after a restart.
  const state = useAccount()?.sharing?.state;
  const isJoining = state === "waiting";
  const open = isJoining ? "join" : wanted;
  // One that was left behind came here by itself, and is in again.
  useEffect(() => {
    if (wanted === "join" && state === "in") signInOpen.set(false);
  }, [wanted, state]);
  return (
    <Dialog
      open={open !== false}
      onOpenChange={(next) => {
        if (next) return;
        signInOpen.set(false);
        if (isJoining) void signOut();
      }}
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
        {open === "email" && <Steps />}
        {open === "join" && <Join />}
      </DialogContent>
    </Dialog>
  );
}
