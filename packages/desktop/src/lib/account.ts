import { i18n, type MessageDescriptor } from "@lingui/core";
import { msg, t } from "@lingui/core/macro";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { createAtom } from "@tanstack/store";
import type { Device as ListedDevice } from "@thinkite/protocol";
import { picked, switchTo } from "./computers";
import { queryClient } from "./query";
import { SERVER_URL, server } from "./server";

// The Thinkite account that this Mac is in. The server has the sign-in, and
// `thinkite login` in a terminal is the same one: the sign-in dialog and
// Settings › Devices show what it says.

export interface AccountStatus {
  user: { email: string } | null;
  /** Another device signed this Mac out. */
  wasTurnedOut: boolean;
}

export interface Device extends ListedDevice {
  /** A computer, whose ID is its public key. Its chats and settings can be opened here. */
  isComputer: boolean;
}

/** What the server says, as far as it is needed here. */
interface Remote {
  accountID: string | null;
  email: string | null;
  wasTurnedOut: boolean;
}

const MESSAGES: Record<string, MessageDescriptor> = {
  invalid_email: msg`That doesn't look like an email address.`,
  invalid_code: msg`That code isn't right. Check it and try again.`,
  code_expired: msg`That code has expired. Send a new one.`,
  too_many_attempts: msg`Too many wrong codes. Send a new one.`,
  rate_limited: msg`Too many tries. Wait a minute, then try again.`,
  too_many_mails: msg`Too many codes. Try again in an hour.`,
  too_many_computers: msg`Your account has too many computers. Remove one on another device.`,
  signed_out: msg`You were signed out. Sign in again.`,
  clock: msg`This Mac's clock seems to be wrong. Set it, then try again.`,
};
const UNREACHABLE = msg`Couldn't reach the account service. Check your connection and try again.`;

/** Whether the sign-in dialog is open. */
export const signInOpen = createAtom(false);

export const accountKeys = {
  status: ["account", "status"] as const,
  devices: ["account", "devices"] as const,
};

async function ask<T>(method: string, path = "", body?: object): Promise<T> {
  const url = `${SERVER_URL}/api/experimental/remote${path}`;
  const res = await server.ask(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (res.status === 204) return undefined as T;
  const told = (await res.json().catch(() => ({}))) as T & { kind?: string };
  if (!res.ok)
    throw new Error(i18n._(MESSAGES[told.kind ?? ""] ?? UNREACHABLE));
  return told;
}

const statusOf = (remote: Remote): AccountStatus => ({
  user: remote.accountID === null ? null : { email: remote.email ?? "" },
  wasTurnedOut: remote.wasTurnedOut,
});

const accountQuery = queryOptions({
  queryKey: accountKeys.status,
  queryFn: async () => statusOf(await ask<Remote>("GET")),
});

/** The account's state. The server says when it changes. */
export const useAccount = (): AccountStatus | null =>
  useQuery(accountQuery).data ?? null;

/** Undefined while loading, null when the server cannot say. */
export function useIsSignedIn(): boolean | null | undefined {
  const { data, isPending } = useQuery(accountQuery);
  return isPending ? undefined : data ? data.user !== null : null;
}

/** The server says that something changed. */
export const rereadAccount = () =>
  queryClient.invalidateQueries({ queryKey: ["account"] });

/** Where the account is signed in; undefined while it is not known, and
 *  without an account. The server hears with it whether this Mac still is.
 *  `isWatched` while the user looks at the list. */
export function useDevices(isWatched = false) {
  const email = useAccount()?.user?.email;
  return useQuery({
    queryKey: [...accountKeys.devices, email],
    queryFn: () => ask<Device[]>("GET", "/device"),
    enabled: email !== undefined,
    // The account service sleeps while nobody asks it.
    staleTime: isWatched ? 0 : 5 * 60_000,
    refetchInterval: isWatched && 30_000,
  });
}

/** The computers that the window can work on, this Mac first. */
export function useComputers(): { id: string | null; name: string }[] {
  const { data = [] } = useDevices();
  const others = data
    .filter((device) => device.isComputer && !device.current)
    .map(({ id, name }) => ({ id, name: name ?? t`Computer` }));
  // The one in use stays there while the account can't be asked.
  if (picked !== null && !others.some(({ id }) => id === picked?.id))
    others.push(picked);
  return [{ id: null, name: t`This Mac` }, ...others];
}

/** Send a change; the answer is the new state. */
async function change(method: string, body?: object): Promise<void> {
  const remote = await ask<Remote>(method, "", body);
  // Not an answer that was on its way before.
  await queryClient.cancelQueries({ queryKey: accountKeys.status });
  queryClient.setQueryData(accountKeys.status, statusOf(remote));
}

export const sendCode = (email: string) => ask("POST", "/mail", { email });

export const signIn = (email: string, code: string) =>
  change("PUT", { email, code });

/** Signing in with Google or Apple. The browser comes back to the server here. */
export const browserSignIn = {
  async begin(provider: "apple" | "google") {
    const attempt = await ask<{ attemptID: string; url: string }>(
      "POST",
      "/browser",
      { provider },
    );
    window.open(attempt.url, "_blank");
    return attempt;
  },
  status: (id: string) => ask<{ status: string }>("GET", `/browser/${id}`),
  cancel: (id: string) => ask("DELETE", `/browser/${id}`),
};

/** Without the account, only this Mac is left to work on. */
export const signOut = () => change("DELETE").then(() => switchTo(null));

export const removeDevice = (id: string) =>
  ask("DELETE", `/device/${encodeURIComponent(id)}`).finally(() =>
    queryClient.invalidateQueries({ queryKey: accountKeys.devices }),
  );
