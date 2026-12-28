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
import {
  allow,
  isSignedIn,
  refuse,
  sendCode,
  signIn,
  waitingComputer,
} from "./api";

// Where `thinkite login` sends people: they sign in, see which computer
// waits, and allow it or not. The code that it waits with is not shown when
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

function ConfirmForm({
  code,
  onDone,
}: {
  code: string;
  onDone: (result: Result) => void;
}) {
  const adding = useRequest();
  const refusing = useRequest();
  const isBusy = adding.isBusy || refusing.isBusy;
  return (
    <Field>
      <Button
        disabled={isBusy}
        onClick={() =>
          void adding.run(async () => {
            onDone((await allow(code)) ? "needsCode" : "added");
          })
        }
      >
        {adding.isBusy && <Spinner />}
        Add this computer
      </Button>
      <Button
        variant="outline"
        disabled={isBusy}
        onClick={() =>
          void refusing.run(async () => {
            await refuse(code);
            onDone("refused");
          })
        }
      >
        {refusing.isBusy && <Spinner />}
        This isn't my computer
      </Button>
      <FieldError>{adding.error ?? refusing.error}</FieldError>
    </Field>
  );
}

type Result = "added" | "needsCode" | "refused";

type Step =
  | { at: "code"; problem: string | null }
  | { at: "email" }
  | { at: "otp"; address: string }
  | { at: "confirm"; computer: string }
  | { at: "done"; result: Result };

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
      const { name } = await waitingComputer(code);
      setStep({ at: "confirm", computer: name });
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
          <div className="rounded-2xl bg-muted p-4 text-center text-lg wrap-anywhere">
            {step.computer}
          </div>
          <ConfirmForm
            code={code}
            onDone={(result) => setStep({ at: "done", result })}
          />
        </Page>
      );
    case "done":
      switch (step.result) {
        case "needsCode":
          return (
            <Page
              title="One more step"
              description={
                digits
                  ? "Enter this code in Thinkite on your phone or another computer."
                  : "The terminal shows a code. Enter it in Thinkite on your phone or another computer."
              }
            >
              {digits && (
                <div className="rounded-2xl bg-muted py-4 text-center font-mono text-2xl tracking-wider">
                  {digits.slice(0, 3)} {digits.slice(3)}
                </div>
              )}
            </Page>
          );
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
