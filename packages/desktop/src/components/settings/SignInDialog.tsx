import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from "@/components/ui/input-otp";
import { Spinner } from "@/components/ui/spinner";
import {
  type AccountStatus,
  accountKeys,
  sendCode,
  signIn,
  signInOpen,
} from "@/lib/account";
import { openSettings } from "@/lib/prefs";
import { queryClient } from "@/lib/query";
import { messageOf } from "./parts";

// Signing in: an email address, then the six-digit code sent to it. An
// address the service hasn't seen becomes a new account, so there is no
// separate sign-up.

const CODE_LENGTH = 6;

/** One request at a time, and what went wrong with the last. */
function useRequest() {
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };
  return { isBusy, error, run, clear: () => setError(null) };
}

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

function EmailStep({
  email,
  onChange,
  onSent,
}: {
  email: string;
  onChange: (next: string) => void;
  onSent: (address: string) => void;
}) {
  const { isBusy, error, run, clear } = useRequest();
  const address = email.trim();
  return (
    <>
      <Header title="Sign in to Thinkite">
        Use the same account on your phone to reach this Mac from it.
      </Header>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await sendCode(address);
            onSent(address);
          });
        }}
      >
        <FieldGroup>
          <Field data-invalid={error !== null}>
            <FieldLabel htmlFor="sign-in-email">Email</FieldLabel>
            <Input
              id="sign-in-email"
              type="email"
              autoFocus
              autoComplete="email"
              placeholder="you@example.com"
              aria-invalid={error !== null}
              value={email}
              onChange={(e) => {
                onChange(e.target.value);
                clear();
              }}
            />
            <FieldError>{error}</FieldError>
          </Field>
          <Field>
            <Button type="submit" disabled={address === "" || isBusy}>
              {isBusy && <Spinner />}
              Continue
            </Button>
          </Field>
        </FieldGroup>
      </form>
    </>
  );
}

function CodeStep({
  address,
  onBack,
}: {
  address: string;
  onBack: () => void;
}) {
  const check = useRequest();
  const again = useRequest();
  const [code, setCode] = useState("");
  const [isResent, setResent] = useState(false);
  const error = check.error ?? again.error;

  const verify = (value: string) => {
    setResent(false);
    void check.run(async () => {
      const status = await signIn(address, value).catch((err: unknown) => {
        setCode("");
        throw err;
      });
      signInOpen.set(false);
      // Signing in changes nothing by itself: what it is for, the remote
      // control switch, is on that page.
      if (!status.remoteControl.enabled) openSettings("account");
    });
  };

  return (
    <>
      <Header title="Check your email" onBack={onBack}>
        Enter the 6-digit code sent to {address}.
      </Header>
      <FieldGroup>
        <Field data-invalid={error !== null}>
          <InputOTP
            // A new one takes the focus once it can be typed in again.
            key={String(check.isBusy)}
            autoFocus
            aria-label="Code"
            maxLength={CODE_LENGTH}
            // Else it is made wider for a password manager's icon, and
            // sticks out of the dialog.
            pushPasswordManagerStrategy="none"
            // A pasted code may bring spaces along.
            pasteTransformer={(text) => text.replace(/\D/g, "")}
            pattern="^\d*$"
            disabled={check.isBusy}
            value={code}
            onChange={(next) => {
              setCode(next);
              check.clear();
              again.clear();
            }}
            onComplete={verify}
          >
            <InputOTPGroup className="w-full">
              {Array.from({ length: CODE_LENGTH }, (_, i) => (
                <InputOTPSlot
                  key={i}
                  index={i}
                  aria-invalid={error !== null}
                  className="flex-1"
                />
              ))}
            </InputOTPGroup>
          </InputOTP>
          <FieldError>{error}</FieldError>
        </Field>
        <Field>
          <Button
            variant="outline"
            disabled={check.isBusy || again.isBusy || isResent}
            onClick={() => {
              setCode("");
              check.clear();
              void again.run(async () => {
                await sendCode(address);
                setResent(true);
              });
            }}
          >
            {(check.isBusy || again.isBusy) && <Spinner />}
            {check.isBusy
              ? "Signing in…"
              : isResent
                ? "New code sent"
                : "Send a new code"}
          </Button>
        </Field>
      </FieldGroup>
    </>
  );
}

/** Gone with the dialog, so it opens on the first step. */
function Steps() {
  // Still there on the way back from the code.
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  return sentTo === null ? (
    <EmailStep email={email} onChange={setEmail} onSent={setSentTo} />
  ) : (
    <CodeStep address={sentTo} onBack={() => setSentTo(null)} />
  );
}

export function SignInDialog() {
  const open = useSelector(signInOpen);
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
