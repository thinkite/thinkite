import { type ReactNode, useEffect, useState } from "react";
import {
  CodeForm,
  EmailForm,
  type Provider,
  ProviderButtons,
  useRequest,
} from "@/components/SignInForms";
import { ThinkiteMark } from "@/components/ThinkiteMark";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import {
  allow,
  type Back,
  goTo,
  refuse,
  sendCode,
  signIn,
  waitingComputer,
} from "./api";

// Where the link of `thinkite login` sends people: they sign in, see which
// computer waits, and allow it or not. Google and Apple bring them back to this page.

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

function ConfirmForm({
  code,
  onDone,
}: {
  code: string;
  onDone: (result: "added" | "refused") => void;
}) {
  const adding = useRequest();
  const refusing = useRequest();
  const isBusy = adding.isBusy || refusing.isBusy;
  return (
    <Field>
      <Button
        disabled={isBusy}
        onClick={() =>
          void adding.run(() => allow(code).then(() => onDone("added")))
        }
      >
        {adding.isBusy && <Spinner />}
        Add this computer
      </Button>
      <Button
        variant="outline"
        disabled={isBusy}
        onClick={() =>
          void refusing.run(() => refuse(code).then(() => onDone("refused")))
        }
      >
        {refusing.isBusy && <Spinner />}
        This isn't my computer
      </Button>
      <FieldError>{adding.error ?? refusing.error}</FieldError>
    </Field>
  );
}

type Step =
  | { at: "email" }
  | { at: "otp"; address: string }
  | { at: "confirm"; computer: string }
  | { at: "done"; result: "added" | "refused" | "gone" };

export function AddComputer({
  computer: code,
  back,
}: {
  /** The code it waits with. */
  computer: string;
  back?: Back;
}) {
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<Step>(
    code ? { at: "email" } : { at: "done", result: "gone" },
  );

  const look = async () => {
    const computer = await waitingComputer(code);
    setStep(
      computer
        ? { at: "confirm", computer: computer.name }
        : { at: "done", result: "gone" },
    );
  };

  const [provider, setProvider] = useState<Provider | null>(
    back?.provider ?? null,
  );
  const other = useRequest();
  useEffect(() => {
    if (back) void other.run(() => back.finish().then(look));
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
          >
            <ProviderButtons
              busy={other.isBusy ? provider : null}
              error={other.error}
              onClick={(next) => {
                setProvider(next);
                void other.run(() => goTo(next, code));
              }}
            />
          </EmailForm>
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
          description="Add it only if you just ran thinkite login on it yourself."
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
        case "added":
          return (
            <Page
              title="Computer added"
              description="You can use it in Thinkite on your other devices now. You can close this page."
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
