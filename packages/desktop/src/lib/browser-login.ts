import { t } from "@lingui/core/macro";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";

interface Attempt {
  attemptID: string;
}

/** A login that the server started, and that ends in the user's browser.
 *  Nobody waits for it any more once the component is gone. */
export function useBrowserLogin<T extends Attempt, A extends unknown[]>(login: {
  /** Opens the browser. */
  begin: (...asked: A) => Promise<T>;
  status: (id: string) => Promise<{ status: string; message?: string }>;
  cancel: (id: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const [attempt, setAttempt] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isStarting, setStarting] = useState(false);

  const id = attempt?.attemptID;
  const { data } = useQuery({
    queryKey: ["browser-login", id],
    queryFn: () => login.status(id ?? ""),
    enabled: id !== undefined,
    refetchInterval: ({ state }) =>
      (state.data?.status ?? "pending") === "pending" ? 1000 : false,
    refetchIntervalInBackground: true,
  });
  const status = attempt === null ? null : (data?.status ?? "pending");

  const onDone = useEffectEvent(login.onDone);
  useEffect(() => {
    if (status === "complete") onDone();
  }, [status]);
  const cancel = useEffectEvent((id: string) => {
    void login.cancel(id).catch(() => {});
  });
  useEffect(() => {
    if (id === undefined) return;
    return () => cancel(id);
  }, [id]);

  return {
    attempt,
    isStarting,
    isWaiting: status === "pending",
    error:
      error ??
      (status === "failed"
        ? (data?.message ?? t`The sign-in failed. Try again.`)
        : status === "expired"
          ? t`The sign-in took too long. Start again.`
          : null),
    start: (...asked: A) => {
      setError(null);
      setStarting(true);
      login
        .begin(...asked)
        .then(setAttempt)
        .catch((err: unknown) =>
          setError(err instanceof Error ? err.message : String(err)),
        )
        .finally(() => setStarting(false));
    },
  };
}
