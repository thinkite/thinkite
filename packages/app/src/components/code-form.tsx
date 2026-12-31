import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { CtaButton } from "@/components/cta-button";
import { AccountError } from "@/lib/account";
import { messageOf } from "@/lib/account-instance";

const CODE_LENGTH = 6;

/**
 * The six-digit code from an email: one field, so that pasting it and the
 * keyboard's own suggestion both fill it, which submits it. Used to sign in
 * and to confirm deleting the account.
 */
export function CodeForm({
  email,
  submitLabel,
  destructive = false,
  onSubmit,
  onResend,
}: {
  email: string;
  submitLabel: string;
  destructive?: boolean;
  /** Rejects with what to tell the user. */
  onSubmit: (code: string) => Promise<void>;
  onResend: () => Promise<void>;
}) {
  const { t } = useLingui();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"submit" | "resend" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resent, setResent] = useState(false);

  const run = async (kind: "submit" | "resend", work: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    setResent(false);
    try {
      await work();
      if (kind === "resend") {
        setCode("");
        setResent(true);
      }
    } catch (err) {
      setError(messageOf(err));
      // A refused code is of no more use; one that didn't get through is.
      if (!(err instanceof AccountError && err.code === "unreachable"))
        setCode("");
    } finally {
      setBusy(null);
    }
  };
  const submit = (value: string) => run("submit", () => onSubmit(value));

  return (
    <View>
      <TextInput
        className={`rounded-2xl border bg-gray-100 px-4 py-3.5 text-center font-semibold text-black dark:bg-neutral-900 dark:text-white ${
          error === null ? "border-transparent" : "border-red-500"
        }`}
        // A size without a line height: iOS sets the text of a field low in
        // a taller line.
        style={{
          fontSize: 24,
          letterSpacing: 8,
          fontVariant: ["tabular-nums"],
        }}
        accessibilityLabel={t`Code sent to ${email}`}
        autoFocus
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        value={code}
        onChangeText={(next) => {
          // A pasted code may bring spaces along.
          const digits = next.replace(/\D/g, "").slice(0, CODE_LENGTH);
          setCode(digits);
          setError(null);
          // Deleting the account waits for the button.
          if (!destructive && digits.length === CODE_LENGTH && digits !== code)
            void submit(digits);
        }}
      />
      {error === null ? null : (
        <Text className="mt-2 text-center text-sm text-red-500">{error}</Text>
      )}
      <View className="mt-4">
        <CtaButton
          label={submitLabel}
          destructive={destructive}
          disabled={code.length !== CODE_LENGTH || busy === "resend"}
          busy={busy === "submit"}
          onPress={() => void submit(code)}
        />
      </View>
      <Pressable
        className="mt-4 self-center"
        hitSlop={8}
        disabled={busy !== null}
        onPress={() => void run("resend", onResend)}
      >
        <Text className="text-sm text-gray-500 dark:text-gray-400">
          {busy === "resend"
            ? t`Sending…`
            : resent
              ? t`New code sent`
              : t`Send a new code`}
        </Text>
      </Pressable>
    </View>
  );
}
