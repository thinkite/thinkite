import { useQuery } from "@tanstack/react-query";
import {
  CHATGPT,
  type Client,
  type IntegrationAttempt,
  type IntegrationInfo,
} from "@thinkite/client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { portHere, useComputer } from "@/lib/computers";
import { invalidateCatalog } from "@/lib/query";
import { messageOf } from "./parts";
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
  const computer = useComputer();
  const { client } = computer;
  const [attempt, setAttempt] = useState<
    (IntegrationAttempt & { needsPaste: boolean }) | null
  >(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isStarting, setStarting] = useState(false);

  const id = attempt?.attemptID;
  const { data: status } = useQuery({
    queryKey: ["chatgpt-sign-in", computer.id, id],
    queryFn: () => client.oauthStatus(provider.id, id ?? ""),
    enabled: id !== undefined,
    refetchInterval: ({ state }) =>
      (state.data?.status ?? "pending") === "pending" ? 1000 : false,
    refetchIntervalInBackground: true,
  });
  const isWaiting =
    attempt !== null && (status?.status ?? "pending") === "pending";
  const problem =
    error ??
    (status?.status === "failed"
      ? status.message
      : status?.status === "expired"
        ? "The sign-in took too long. Start again."
        : null);
  const isDone = status?.status === "complete";
  useEffect(() => {
    if (!isDone) return;
    void invalidateCatalog(computer.id);
    onDone();
  }, [isDone, computer.id, onDone]);
  // Nobody waits any more once the dialog is closed.
  useEffect(() => {
    if (id === undefined) return;
    return () => void client.cancelOAuth(provider.id, id).catch(() => {});
  }, [client, provider.id, id]);

  const start = () => {
    setError(null);
    setAddress("");
    setStarting(true);
    begin(client, computer, provider.id)
      .then(setAttempt)
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setStarting(false));
  };
  const paste = () =>
    client
      .completeOAuth(provider.id, id ?? "", address.trim())
      // The status tells how it went.
      .catch(() => {});

  return (
    <Field data-invalid={problem !== null}>
      <Button type="button" disabled={isStarting} onClick={start}>
        {isStarting || isWaiting ? <Spinner /> : <ProviderIcon id="openai" />}
        Continue with ChatGPT
      </Button>
      <FieldDescription>
        {isWaiting
          ? "Finish in your browser."
          : "Uses your ChatGPT plan: Go, Plus, Pro or Business."}
      </FieldDescription>
      {isWaiting && attempt.needsPaste && (
        <>
          <FieldLabel htmlFor="chatgpt-address">
            Paste the address of the page that can't be opened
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
              Continue
            </Button>
          </div>
        </>
      )}
      {problem !== null && <FieldError>{problem}</FieldError>}
    </Field>
  );
}
