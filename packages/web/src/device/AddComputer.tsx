import { type ReactNode, useState } from "react";
import { CodeForm, EmailForm, useRequest } from "@/components/SignInForms";
import { ThinkiteMark } from "@/components/ThinkiteMark";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import {
  allow,
  isSignedIn,
  refuse,
  sendCode,
  signIn,
  waitingComputer,
} from "./api";

// Where `thinkite login` sends people: they sign in, see which computer
// waits, and allow it or not. If another device has to be told a code
// anyway, that comes at once, and they can still take it back. The code that it waits with is not shown when
// the link had it: the user would only compare the link with itself, and
// mistake it for the one that another device has to be told. More ways to sign in belong
// below the email address; the computer that waits does not notice.

const HALF = 4;

/** A code as people type it: in any case, with or without the dash. */
const readCode = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, 2 * HALF);

/** The layout of shadcn's login-05. */
function Page({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-background p-6 md:p-10">
      <main className="flex w-full max-w-sm flex-col gap-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <ThinkiteMark className="mb-2 size-12" />
          <h1 className="max-w-full text-xl text-balance wrap-anywhere">
            {title}
          </h1>
          <FieldDescription className="text-center text-balance">
            {description}
          </FieldDescription>
        </div>
        {children}
      </main>
    </div>
  );
}

const Command = () => (
  <code className="font-mono text-foreground">thinkite login</code>
);

const slots = (from: number, isInvalid: boolean) => (
  <InputOTPGroup className="flex-1">
    {Array.from({ length: HALF }, (_, i) => (
      <InputOTPSlot
        key={i}
        index={from + i}
        aria-invalid={isInvalid}
        className="flex-1"
      />
    ))}
  </InputOTPGroup>
);

function PairingCodeForm({
  problem,
  submit,
}: {
  problem: string | null;
  submit: (code: string) => Promise<unknown>;
}) {
  const { isBusy, error, run, clear } = useRequest();
  const [typed, setTyped] = useState<string | null>(null);
  // Typing says that the problem was seen.
  const shown = error ?? (typed === null ? problem : null);
  return (
    <Field data-invalid={shown !== null}>
      <InputOTP
        autoFocus
        aria-label="Code"
        maxLength={2 * HALF}
        inputMode="text"
        autoCapitalize="characters"
        autoComplete="off"
        pushPasswordManagerStrategy="none"
        pasteTransformer={readCode}
        pattern="^[A-Za-z]*$"
        disabled={isBusy}
        value={typed ?? ""}
        onChange={(next) => {
          setTyped(readCode(next));
          clear();
        }}
        onComplete={(code: string) => void run(() => submit(readCode(code)))}
      >
        {slots(0, shown !== null)}
        <InputOTPSeparator className="px-1 text-muted-foreground" />
        {slots(HALF, shown !== null)}
      </InputOTP>
      <FieldError>{shown}</FieldError>
    </Field>
  );
}

/** The computer, and what another device has to be told. */
function Computer({ name, digits }: { name: string; digits?: string | null }) {
  return (
    <div className="flex flex-col gap-1 rounded-2xl bg-muted p-4 text-center">
      <div className={cn("wrap-anywhere", !digits && "text-lg")}>{name}</div>
      {digits && (
        <div className="font-mono text-2xl tracking-wider">
          {digits.slice(0, 3)} {digits.slice(3)}
        </div>
      )}
    </div>
  );
}

function Refuse({
  code,
  isDisabled,
  onDone,
}: {
  code: string;
  isDisabled?: boolean;
  onDone: () => void;
}) {
  const { isBusy, error, run } = useRequest();
  return (
    <>
      <Button
        variant="outline"
        disabled={isBusy || isDisabled}
        onClick={() => void run(() => refuse(code).then(onDone))}
      >
        {isBusy && <Spinner />}
        This isn't my computer
      </Button>
      <FieldError>{error}</FieldError>
    </>
  );
}

function ConfirmForm({
  code,
  onDone,
}: {
  code: string;
  onDone: (result: "added" | "refused") => void;
}) {
  const { isBusy, error, run } = useRequest();
  return (
    <Field>
      <Button
        disabled={isBusy}
        onClick={() => void run(() => allow(code).then(() => onDone("added")))}
      >
        {isBusy && <Spinner />}
        Add this computer
      </Button>
      <FieldError>{error}</FieldError>
      <Refuse
        code={code}
        isDisabled={isBusy}
        onDone={() => onDone("refused")}
      />
    </Field>
  );
}

type Step =
  | { at: "code"; problem: string | null }
  | { at: "email" }
  | { at: "otp"; address: string }
  | { at: "confirm"; computer: string }
  | { at: "digits"; computer: string }
  | { at: "done"; result: "added" | "refused" };

export function AddComputer({
  given,
  digits,
}: {
  given: string;
  /** What another device has to be told, if the link had it. */
  digits: string | null;
}) {
  const [code, setCode] = useState(() => readCode(given));
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>(
    code.length === 2 * HALF ? { at: "email" } : { at: "code", problem: null },
  );

  /** With a code nobody waits with, the next one can still work. */
  const look = async (code: string) => {
    try {
      const { name, needsCode } = await waitingComputer(code);
      // Nothing is shared before the user enters the code, so that is where
      // they say whether it is theirs.
      if (needsCode) await allow(code);
      setStep({ at: needsCode ? "digits" : "confirm", computer: name });
    } catch (err) {
      setStep({
        at: "code",
        problem: err instanceof Error ? err.message : String(err),
      });
    }
  };

  switch (step.at) {
    case "code":
      return (
        <Page
          title="Add a computer"
          description={
            <>
              Run <Command /> on that computer, and enter the code it shows.
            </>
          }
        >
          <PairingCodeForm
            // Empty again after a code that didn't work.
            key={code}
            problem={step.problem}
            submit={async (next) => {
              setCode(next);
              if (isSignedIn()) await look(next);
              else setStep({ at: "email" });
            }}
          />
        </Page>
      );
    case "email":
      return (
        <Page
          title="Sign in to Thinkite"
          description="Use the same account as on your phone. A new address makes a new account."
        >
          <EmailForm
            email={email}
            onChange={setEmail}
            send={async (address) => {
              await sendCode(address);
              setStep({ at: "otp", address });
            }}
          />
        </Page>
      );
    case "otp":
      return (
        <Page
          title="Check your email"
          description={
            <>
              Enter the 6-digit code sent to {step.address}.{" "}
              <a
                href="#email"
                onClick={(e) => {
                  e.preventDefault();
                  setStep({ at: "email" });
                }}
              >
                Use another address
              </a>
            </>
          }
        >
          <CodeForm
            send={() => sendCode(step.address)}
            signIn={async (otp) => {
              await signIn(step.address, otp);
              await look(code);
            }}
          />
        </Page>
      );
    case "confirm":
      return (
        <Page
          title="Is this your computer?"
          description="It will be added to your account."
        >
          <Computer name={step.computer} />
          <ConfirmForm
            code={code}
            onDone={(result) => setStep({ at: "done", result })}
          />
        </Page>
      );
    case "digits":
      return (
        <Page
          title="Enter this code on another device"
          description={
            digits
              ? "Open Thinkite on your phone or another computer."
              : "The terminal shows a code. Open Thinkite on your phone or another computer, and enter it there."
          }
        >
          <Computer name={step.computer} digits={digits} />
          <Field>
            <Refuse
              code={code}
              onDone={() => setStep({ at: "done", result: "refused" })}
            />
          </Field>
        </Page>
      );
    case "done":
      switch (step.result) {
        case "added":
          return (
            <Page
              title="Computer added"
              description="You can close this page."
            />
          );
        case "refused":
          return (
            <Page
              title="Not added"
              description="If somebody sent you the link, they may have tried to get into your account."
            />
          );
      }
  }
}
