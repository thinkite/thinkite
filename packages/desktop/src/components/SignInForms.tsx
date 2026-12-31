import { Trans, useLingui } from "@lingui/react/macro";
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

// Signing in: an email address, then the six-digit code sent to it. Or Google
// or Apple, who vouch for the address, so all lead to the same account. An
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
          <FieldLabel htmlFor="sign-in-email">
            <Trans>Email</Trans>
          </FieldLabel>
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
            <Trans>Continue</Trans>
          </Button>
        </Field>
        {children}
      </FieldGroup>
    </form>
  );
}

export type Provider = "apple" | "google";

/** The ways to sign in with an account that the user has elsewhere. */
export function ProviderButtons({
  busy,
  error,
  note,
  onClick,
}: {
  busy: Provider | null;
  error: string | null;
  note?: string | undefined;
  onClick: (provider: Provider) => void;
}) {
  return (
    <Field data-invalid={error !== null}>
      <Button
        type="button"
        variant="outline"
        // The only two colors that Apple allows.
        className="text-black dark:text-white"
        onClick={() => onClick("apple")}
      >
        {busy === "apple" ? <Spinner /> : <AppleLogo />}
        <Trans>Continue with Apple</Trans>
      </Button>
      <Button type="button" variant="outline" onClick={() => onClick("google")}>
        {busy === "google" ? <Spinner /> : <GoogleLogo />}
        <Trans>Continue with Google</Trans>
      </Button>
      {note && <FieldDescription>{note}</FieldDescription>}
      <FieldError>{error}</FieldError>
    </Field>
  );
}

const AppleLogo = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
  </svg>
);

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
  const { t } = useLingui();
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
          aria-label={t`Code`}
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
            ? t`Signing in…`
            : isResent
              ? t`New code sent`
              : t`Send a new code`}
        </Button>
      </Field>
    </FieldGroup>
  );
}
