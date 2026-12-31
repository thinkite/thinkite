import { t } from "@lingui/core/macro";
import { CHATGPT, type Client } from "@thinkite/client";

export interface SignInPage {
  /** Listens on this port of the phone, which leads to the same one of the
   *  computer, until it is null. */
  listen: (port: number | null) => Promise<void>;
  /** Shows a page until the user or `close` closes it. */
  open: (url: string) => Promise<unknown>;
  close: () => void;
}

/**
 * Signs the computer in to a ChatGPT plan. The page sends the browser back to
 * the computer, by its address for itself, so the phone listens there. The
 * tokens never come here. False if the user closed the page.
 */
export async function signInToChatGpt(
  client: Pick<Client, "startOAuth" | "oauthStatus" | "cancelOAuth">,
  provider: string,
  { listen, open, close }: SignInPage,
  pause = 700,
): Promise<boolean> {
  const { attemptID, url } = await client.startOAuth(provider, CHATGPT);
  const back = new URL(url).searchParams.get("redirect_uri") ?? "";
  let isOpen = true;
  try {
    await listen(Number(new URL(back).port));
    const closed = open(url).finally(() => (isOpen = false));
    for (;;) {
      const wasOpen = isOpen;
      // Out of reach for a while, if the user looks something up elsewhere.
      const now = await client
        .oauthStatus(provider, attemptID)
        .catch(() => null);
      if (now?.status === "complete") return true;
      if (now?.status === "failed") throw new Error(now.message);
      if (now?.status === "expired")
        throw new Error(t`The sign-in took too long. Start again.`);
      if (!wasOpen) {
        void client.cancelOAuth(provider, attemptID).catch(() => {});
        return false;
      }
      await Promise.race([closed, new Promise((r) => setTimeout(r, pause))]);
    }
  } finally {
    if (isOpen) close();
    void listen(null);
  }
}
