import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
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
  sendStartOverCode,
  signIn,
  signInOpen,
  signOut,
  startOver,
  useAccount,
} from "@/lib/account";
import { openSettings, prefs } from "@/lib/prefs";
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
function Join({ email }: { email: string }) {
  // The server hears of it, and this asks the server.
  const code = useAccount(1_000)?.sharing?.code;
  const { isBusy, error, run } = useRequest();
  const [isStartingOver, setStartingOver] = useState(false);
  const [isMailed, setMailed] = useState(false);
  const isOpened = useRef(false);
  useEffect(() => {
    if (isOpened.current) return;
    isOpened.current = true;
    // The one from the last time was only good for minutes.
    if (!code) void run(newJoinCode);
  }, [code, run]);
  // It may be over because another device signed this Mac out.
  useEffect(() => () => void checkAccount().catch(() => {}), []);
  return (
    <>
      {isMailed ? (
        <>
          <Header title="Check your email" onBack={() => setMailed(false)}>
            Enter the 6-digit code sent to {email}.
          </Header>
          <CodeForm send={sendStartOverCode} signIn={startOver} />
        </>
      ) : (
        <>
          <Header title="Enter this code on another device">
            Use one that is signed in as {email}.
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
                I lost my other devices
              </Button>
              <Button
                variant="ghost"
                disabled={isBusy}
                // Then the dialog is back at its first step.
                onClick={() => void run(signOut)}
              >
                Use another account
              </Button>
            </Field>
          </FieldGroup>
        </>
      )}
      {/* Stays while it closes, or the focus would go behind this dialog. */}
      <ConfirmDialog
        open={isStartingOver}
        onOpenChange={setStartingOver}
        title="Start over with this Mac?"
        description="Your other devices are signed out and lose your account's API keys. If a device was lost or stolen, also replace the keys at your providers."
        action="Continue"
        onConfirm={() =>
          void run(() => sendStartOverCode().then(() => setMailed(true)))
        }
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
          After you sign in, this Mac uses your account's API keys instead of
          its own.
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
          const isWelcomed = prefs.get().welcomed;
          const status = await signIn(sentTo, code);
          // Else there is one more step.
          if (status.sharing?.state !== "waiting") signInOpen.set(false);
          // The remote control switch is on that page. The welcome page goes
          // straight to the app instead.
          if (!status.remoteControl.enabled && isWelcomed)
            openSettings("account");
        }}
      />
    </>
  );
}

/** Once each time the app starts. */
let isReminded = false;

export function SignInDialog() {
  const open = useSelector(signInOpen);
  const sharing = useAccount()?.sharing;
  const state = sharing?.state;
  useEffect(() => {
    if (state === "in") signInOpen.set(false);
    // Signing in is not done yet, which nothing else says.
    if (state === "waiting" && !isReminded) {
      isReminded = true;
      signInOpen.set(true);
    }
  }, [state]);
  const isJoining = state === "waiting";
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
        {sharing && isJoining && <Join email={sharing.email} />}
        {/* Nothing while it closes, once signed in. */}
        {!isJoining && state !== "in" && <Steps />}
      </DialogContent>
    </Dialog>
  );
}
