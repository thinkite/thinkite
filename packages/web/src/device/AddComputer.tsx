import { type ReactNode, useState } from "react";
import { CodeForm, EmailForm, useRequest } from "@/components/SignInForms";
import { ThinkiteMark } from "@/components/ThinkiteMark";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { allow, refuse, sendCode, signIn, waitingComputer } from "./api";

// Where the link of `thinkite login` sends people: they sign in, see which
// computer waits, and allow it or not. If another device has to be told a
// code anyway, that comes at once, and they can still take it back. The code
// in the link itself is not shown: the user would only mistake it for the one
// that another device has to be told. More ways to sign in belong below the
// email address; the computer that waits does not notice.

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
  onDone: (needsCode: boolean | "refused") => void;
}) {
  const { isBusy, error, run } = useRequest();
  return (
    <Field>
      <Button
        disabled={isBusy}
        onClick={() => void run(() => allow(code).then(onDone))}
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
  | { at: "email" }
  | { at: "otp"; address: string }
  | { at: "confirm"; computer: string }
  | { at: "digits"; computer: string }
  | { at: "done"; result: "added" | "refused" | "gone" };

export function AddComputer({
  code,
  digits,
}: {
  code: string;
  /** What another device has to be told, if the link had it. */
  digits: string | null;
}) {
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>(
    code ? { at: "email" } : { at: "done", result: "gone" },
  );

  const look = async () => {
    const computer = await waitingComputer(code);
    if (!computer) return setStep({ at: "done", result: "gone" });
    // Nothing is shared before the user enters the code, so that is where
    // they say whether it is theirs.
    if (computer.needsCode) await allow(code);
    setStep({
      at: computer.needsCode ? "digits" : "confirm",
      computer: computer.name,
    });
  };

  switch (step.at) {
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
              await look();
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
            onDone={(result) => {
              if (result === "refused") setStep({ at: "done", result });
              // Another device may have been faster meanwhile.
              else if (result)
                setStep({ at: "digits", computer: step.computer });
              else setStep({ at: "done", result: "added" });
            }}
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
        case "gone":
          return (
            <Page
              title="This link doesn't work any more"
              description={
                <>
                  Run <code className="font-mono">thinkite login</code> on the
                  computer again, and open the new link.
                </>
              }
            />
          );
      }
  }
}
