import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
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

// Signing in: an email address, then the six-digit code sent to it. Or
// Google, which vouches for the address, so both lead to the same account. An
// address the service hasn't seen becomes a new one, so there is no separate
// sign-up. The dialog in Settings and the account service's page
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
  children,
}: {
  email: string;
  onChange: (next: string) => void;
  /** Sends the code, and goes on to the next step. */
  send: (address: string) => Promise<unknown>;
  /** The other ways to sign in. */
  children: ReactNode;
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
        {children}
      </FieldGroup>
    </form>
  );
}

export function GoogleButton({
  isBusy,
  error,
  note,
  onClick,
}: {
  isBusy: boolean;
  error: string | null;
  note?: string | undefined;
  onClick: () => void;
}) {
  return (
    <Field data-invalid={error !== null}>
      <Button type="button" variant="outline" onClick={onClick}>
        {isBusy ? <Spinner /> : <GoogleLogo />}
        Continue with Google
      </Button>
      {note && <FieldDescription>{note}</FieldDescription>}
      <FieldError>{error}</FieldError>
    </Field>
  );
}

/** In the colors that Google asks for. */
const GoogleLogo = () => (
  <svg viewBox="0 0 48 48" aria-hidden="true">
    <path
      fill="#EA4335"
      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
    />
    <path
      fill="#4285F4"
      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
    />
    <path
      fill="#FBBC05"
      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
    />
    <path
      fill="#34A853"
      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
    />
  </svg>
);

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
