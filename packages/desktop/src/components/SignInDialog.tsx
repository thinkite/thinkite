import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useSelector } from "@tanstack/react-store";
import { type ReactNode, useState } from "react";
import { sendCode, signIn, signInOpen } from "../lib/account";
import { openSettings } from "../lib/prefs";

// Signing in: an email address, then the six-digit code sent to it. An
// address the service hasn't seen becomes a new account, so there is no
// separate sign-up. One dialog, opened from the sidebar's account button
// and from Settings → Account.

const CODE_LENGTH = 6;

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function Step({
  onSubmit,
  children,
}: {
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

function SignInForm() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resent, setResent] = useState(false);

  const run = async (kind: "send" | "verify", work: () => Promise<unknown>) => {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    setResent(false);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  };

  const send = () =>
    run("send", async () => {
      await sendCode(email.trim());
      setCode("");
      setResent(step === "code");
      setStep("code");
    });

  const verify = (value: string) =>
    run("verify", async () => {
      const status = await signIn(email.trim(), value);
      signInOpen.set(false);
      // Signing in changes nothing by itself: what it is for, the remote
      // control switch, is on that page.
      if (!status.remoteControl.enabled) openSettings("account");
    });

  const status =
    error === null ? undefined : { type: "error" as const, message: error };

  if (step === "email")
    return (
      <Step onSubmit={() => void send()}>
        <Text size="sm" color="secondary">
          Use the same account on your phone to reach this Mac from it.
          Everything else in Thinkite works without one.
        </Text>
        <TextInput
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          hasAutoFocus
          width="100%"
          value={email}
          onChange={setEmail}
          status={status}
        />
        <Button
          type="submit"
          label="Continue"
          variant="primary"
          isDisabled={email.trim() === ""}
          isLoading={busy === "send"}
        />
      </Step>
    );

  return (
    <Step onSubmit={() => void verify(code)}>
      <Text size="sm" color="secondary">
        {`Enter the 6-digit code sent to ${email.trim()}.`}
      </Text>
      <TextInput
        key="code"
        label="Code"
        inputMode="numeric"
        autoComplete="one-time-code"
        hasAutoFocus
        width="100%"
        value={code}
        onChange={(next) => {
          // A pasted code may bring spaces along.
          const digits = next.replace(/\D/g, "").slice(0, CODE_LENGTH);
          setCode(digits);
          setError(null);
          if (digits.length === CODE_LENGTH && digits !== code)
            void verify(digits);
        }}
        status={status}
      />
      <Button
        type="submit"
        label="Sign in"
        variant="primary"
        isDisabled={code.length !== CODE_LENGTH}
        isLoading={busy === "verify"}
      />
      <div className="flex items-center justify-between">
        <Button
          label="Use another email"
          variant="ghost"
          size="sm"
          isDisabled={busy !== null}
          onClick={() => {
            setStep("email");
            setError(null);
          }}
        />
        <Button
          label={resent ? "New code sent" : "Send a new code"}
          variant="ghost"
          size="sm"
          isDisabled={busy !== null}
          onClick={() => void send()}
        />
      </div>
    </Step>
  );
}

export function SignInDialog() {
  const open = useSelector(signInOpen);
  const onOpenChange = (next: boolean) => signInOpen.set(next);
  return (
    <Dialog
      isOpen={open}
      onOpenChange={onOpenChange}
      width={400}
      // A stray click outside must not lose the code step.
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="Sign in to Thinkite"
            onOpenChange={onOpenChange}
          />
        }
        content={
          <LayoutContent>
            {/* Unmounted while closed, so it opens on a fresh first step. */}
            {open ? <SignInForm /> : null}
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
