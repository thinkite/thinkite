import { useState } from "react";
import { Button } from "@/components/ui/button";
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

// Signing in: an email address, then the six-digit code sent to it. An
// address the service hasn't seen becomes a new account, so there is no
// separate sign-up. The dialog in Settings and the account service's page
// (packages/account/web) put their own headings above.

const CODE_LENGTH = 6;

/** One request at a time, and what went wrong with the last. */
export function useRequest() {
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return { isBusy, error, run, clear: () => setError(null) };
}

export function EmailForm({
  email,
  onChange,
  send,
}: {
  email: string;
  onChange: (next: string) => void;
  /** Sends the code, and goes on to the next step. */
  send: (address: string) => Promise<unknown>;
}) {
  const { isBusy, error, run, clear } = useRequest();
  const address = email.trim();
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => send(address));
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
  );
}

export function SixDigits({
  value,
  isBusy,
  isInvalid,
  onChange,
  onComplete,
}: {
  value: string;
  isBusy: boolean;
  isInvalid: boolean;
  onChange: (next: string) => void;
  onComplete: (code: string) => void;
}) {
  return (
    <InputOTP
      // A new one takes the focus once it can be typed in again.
      key={String(isBusy)}
      autoFocus
      aria-label="Code"
      maxLength={CODE_LENGTH}
      // Else it is made wider for a password manager's icon, and
      // sticks out of the dialog.
      pushPasswordManagerStrategy="none"
      // A pasted code may bring spaces along.
      pasteTransformer={(text) => text.replace(/\D/g, "")}
      pattern="^\d*$"
      disabled={isBusy}
      value={value}
      onChange={onChange}
      onComplete={onComplete}
    >
      <InputOTPGroup className="w-full">
        {Array.from({ length: CODE_LENGTH }, (_, i) => (
          <InputOTPSlot
            key={i}
            index={i}
            aria-invalid={isInvalid}
            className="flex-1"
          />
        ))}
      </InputOTPGroup>
    </InputOTP>
  );
}

export function CodeForm({
  send,
  signIn,
}: {
  /** Sends another code. */
  send: () => Promise<unknown>;
  signIn: (code: string) => Promise<unknown>;
}) {
  const check = useRequest();
  const again = useRequest();
  const [code, setCode] = useState("");
  const [isResent, setResent] = useState(false);
  const error = check.error ?? again.error;

  const verify = (value: string) => {
    setResent(false);
    void check.run(() =>
      signIn(value).catch((err: unknown) => {
        setCode("");
        throw err;
      }),
    );
  };

  return (
    <FieldGroup>
      <Field data-invalid={error !== null}>
        <SixDigits
          isBusy={check.isBusy}
          isInvalid={error !== null}
          value={code}
          onChange={(next) => {
            setCode(next);
            check.clear();
            again.clear();
          }}
          onComplete={verify}
        />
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
              await send();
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
  );
}
