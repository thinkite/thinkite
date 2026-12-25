import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Icon } from "@astryxdesign/core/Icon";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useSelector } from "@tanstack/react-store";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { sendCode, signIn, signInOpen } from "../lib/account";
import { openSettings } from "../lib/prefs";

// Signing in: an email address, then the six-digit code sent to it. An
// address the service hasn't seen becomes a new account, so there is no
// separate sign-up. One dialog, opened from the sidebar's account button
// and from Settings → Account.

const CODE_LENGTH = 6;

// Mirrors the close button at the other end. The header pads what comes
// before the title, which would set the arrow low and the header taller.
const BACK = { marginBlock: -8, marginInlineStart: -8 };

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

/** One request at a time, and what to say about the last one. */
function useRequest() {
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (kind: "send" | "verify", work: () => Promise<unknown>) => {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  };
  const status =
    error === null ? undefined : { type: "error" as const, message: error };
  return { busy, run, status, clearError: () => setError(null) };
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
  const { busy, run, status } = useRequest();
  const address = email.trim();
  return (
    <Step
      onSubmit={() =>
        void run("send", async () => {
          await sendCode(address);
          onSent(address);
        })
      }
    >
      <Text size="sm" color="secondary">
        Use the same account on your phone to reach this Mac from it. Everything
        else in Thinkite works without one.
      </Text>
      <TextInput
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="you@example.com"
        hasAutoFocus
        width="100%"
        value={email}
        onChange={onChange}
        status={status}
      />
      <Button
        type="submit"
        label="Continue"
        variant="primary"
        isDisabled={address === ""}
        isLoading={busy === "send"}
      />
    </Step>
  );
}

function CodeStep({ address }: { address: string }) {
  const { busy, run, status, clearError } = useRequest();
  const [code, setCode] = useState("");
  const [resent, setResent] = useState(false);

  const verify = (value: string) => {
    setResent(false);
    void run("verify", async () => {
      const status = await signIn(address, value);
      signInOpen.set(false);
      // Signing in changes nothing by itself: what it is for, the remote
      // control switch, is on that page.
      if (!status.remoteControl.enabled) openSettings("account");
    });
  };

  return (
    <Step onSubmit={() => verify(code)}>
      <Text size="sm" color="secondary">
        {`Enter the 6-digit code sent to ${address}.`}
      </Text>
      <TextInput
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
          clearError();
          if (digits.length === CODE_LENGTH && digits !== code) verify(digits);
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
      <Button
        label={resent ? "New code sent" : "Send a new code"}
        variant="ghost"
        size="sm"
        isDisabled={busy !== null}
        onClick={() => {
          setResent(false);
          void run("send", async () => {
            await sendCode(address);
            setCode("");
            setResent(true);
          });
        }}
      />
    </Step>
  );
}

export function SignInDialog() {
  const open = useSelector(signInOpen);
  const onOpenChange = (next: boolean) => signInOpen.set(next);
  const [email, setEmail] = useState("");
  /** Where the code went; null while still asking for the address. */
  const [sentTo, setSentTo] = useState<string | null>(null);

  // It opens on a fresh first step. The header stays mounted throughout:
  // its title takes the focus when it mounts, off the field.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setEmail("");
    setSentTo(null);
  }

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
            startContent={
              sentTo === null ? undefined : (
                <Button
                  label="Back"
                  icon={<Icon icon={ArrowLeftIcon} size="sm" />}
                  isIconOnly
                  variant="ghost"
                  style={BACK}
                  onClick={() => setSentTo(null)}
                />
              )
            }
            onOpenChange={onOpenChange}
          />
        }
        content={
          <LayoutContent>
            {!open ? null : sentTo === null ? (
              <EmailStep email={email} onChange={setEmail} onSent={setSentTo} />
            ) : (
              <CodeStep address={sentTo} />
            )}
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
