import { useEffect } from "react";
import { current } from "./computers";
import { queryClient, vcsKeys } from "./query";
import { SERVER_URL } from "./server";

// The repository reads (vcsKeys) follow the folder's changes as the server
// sees them: the agent's edits mid-turn, and a reset, stash or branch switch
// outside the app. Each change reads every query of the folder again.

const SETTLE_MS = 200;
const RETRY_MS = 2000;

async function follow(
  directory: string,
  onChange: () => void,
  signal: AbortSignal,
): Promise<void> {
  const url = new URL("/api/experimental/vcs/event", SERVER_URL);
  url.searchParams.set("location[directory]", directory);
  while (!signal.aborted) {
    try {
      const { body } = await current.ask(url, { signal });
      const reader = body?.pipeThrough(new TextDecoderStream()).getReader();
      for (let part = await reader?.read(); part && !part.done;) {
        if (part.value.includes("vcs.changed")) onChange();
        part = await reader?.read();
      }
    } catch {
      // The server went away, or the panel did.
    }
    if (signal.aborted) return;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    // What happened meanwhile nobody said.
    onChange();
  }
}

export function useGitEvents(directory: string | null | undefined): void {
  useEffect(() => {
    if (!directory) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          void queryClient.invalidateQueries({
            queryKey: vcsKeys.all(directory),
          }),
        SETTLE_MS,
      );
    };
    void follow(directory, settle, abort.signal);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [directory]);
}
