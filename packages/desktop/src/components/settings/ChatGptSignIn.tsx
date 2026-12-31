import { Trans, useLingui } from "@lingui/react/macro";
import { CHATGPT, type Client, type IntegrationInfo } from "@thinkite/client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useBrowserLogin } from "@/lib/browser-login";
import { portHere, useComputer } from "@/lib/computers";
import { invalidateCatalog } from "@/lib/query";
import { ProviderIcon } from "./ProviderIcon";

// "Continue with ChatGPT": the user signs in with the browser, which then
// comes back to the computer that will use the plan. For another computer
// the same port of this Mac leads there. If that one is taken here, the user
// has to paste the address the browser ended at.

/** Starts one, and tells whether the browser finds its way back. */
async function begin(
  client: Client,
  computer: Parameters<typeof portHere>[1],
  provider: string,
) {
  const attempt = await client.startOAuth(provider, CHATGPT);
  const back = new URL(attempt.url).searchParams.get("redirect_uri") ?? "";
  const port = Number(new URL(back).port);
  const here = await portHere(port, computer, true).catch(() => null);
  window.open(attempt.url, "_blank");
  return { ...attempt, needsPaste: here !== port };
}

export function ChatGptSignIn({
  provider,
  onDone,
}: {
  provider: IntegrationInfo;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const computer = useComputer();
  const { client } = computer;
  const [address, setAddress] = useState("");
  const { attempt, isStarting, isWaiting, error, start } = useBrowserLogin({
    begin: () => begin(client, computer, provider.id),
    status: (id) => client.oauthStatus(provider.id, id),
    cancel: (id) => client.cancelOAuth(provider.id, id),
    onDone: () => {
      void invalidateCatalog(computer.id);
      onDone();
    },
  });
  const paste = () =>
    client
      .completeOAuth(provider.id, attempt?.attemptID ?? "", address.trim())
      // The status tells how it went.
      .catch(() => {});

  return (
    <Field data-invalid={error !== null}>
      <Button
        type="button"
        disabled={isStarting}
        onClick={() => {
          setAddress("");
          start();
        }}
      >
        {isStarting || isWaiting ? <Spinner /> : <ProviderIcon id="openai" />}
        <Trans>Continue with ChatGPT</Trans>
      </Button>
      <FieldDescription>
        {isWaiting
          ? t`Finish in your browser.`
          : t`Uses your ChatGPT plan: Go, Plus, Pro or Business.`}
      </FieldDescription>
      {isWaiting && attempt?.needsPaste && (
        <>
          <FieldLabel htmlFor="chatgpt-address">
            <Trans>Paste the address of the page that can't be opened</Trans>
          </FieldLabel>
          <div className="flex gap-2">
            <Input
              id="chatgpt-address"
              autoComplete="off"
              placeholder="http://127.0.0.1…"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              disabled={address.trim() === ""}
              onClick={() => void paste()}
            >
              <Trans>Continue</Trans>
            </Button>
          </div>
        </>
      )}
      {error !== null && <FieldError>{error}</FieldError>}
    </Field>
  );
}
