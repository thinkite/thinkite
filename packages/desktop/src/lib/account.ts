import { useQuery } from "@tanstack/react-query";
import { createAtom } from "@tanstack/store";
import type { DeviceList } from "@thinkite/protocol";
import { queryClient } from "./query";

// The Thinkite account, as the main process reports it (server/account.ts,
// through /api/account): the sidebar's account button, the sign-in dialog
// and Settings → Account all read it. The session itself stays over there.

/** Must match server/account's AccountStatus. */
export interface AccountStatus {
  user: { email: string } | null;
  remoteControl: {
    available: boolean;
    enabled: boolean;
    listening: boolean;
    connected: number;
  };
  notice: "removed_elsewhere" | "signed_out_elsewhere" | null;
}

/** Must match server/account's AccountErrorCode. */
type AccountErrorCode =
  | "invalid_email"
  | "invalid_code"
  | "code_expired"
  | "too_many_attempts"
  | "rate_limited"
  | "too_many_computers"
  | "signed_out"
  | "unavailable"
  | "unreachable";

const MESSAGES: Record<AccountErrorCode, string> = {
  invalid_email: "That doesn't look like an email address.",
  invalid_code: "That code isn't right. Check it and try again.",
  code_expired: "That code has expired. Send a new one.",
  too_many_attempts: "Too many wrong codes. Send a new one.",
  rate_limited: "Too many tries. Wait a minute, then try again.",
  too_many_computers:
    "This account already has 20 computers. Turn remote control off on one of them first.",
  signed_out: "You were signed out. Sign in again.",
  unavailable: "Remote control isn't available right now.",
  unreachable:
    "Couldn't reach the account service. Check your connection and try again.",
};

/** Whether the sign-in dialog is open. */
export const signInOpen = createAtom(false);

export const accountKeys = {
  status: ["account", "status"] as const,
  devices: ["account", "devices"] as const,
};

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & {
    error?: AccountErrorCode;
  };
  if (!res.ok) throw new Error(MESSAGES[body.error ?? "unreachable"]);
  return body;
}

/** The account's state. It can change without the window (a phone removes
 *  this Mac, a device connects), so it is read again now and then. */
export function useAccount(refetchInterval = 30_000): AccountStatus | null {
  const { data } = useQuery({
    queryKey: accountKeys.status,
    queryFn: () =>
      fetch("/api/account").then((res) => answer<AccountStatus>(res)),
    refetchInterval,
  });
  return data ?? null;
}

/** Where the account is signed in. */
export function useDevices(enabled: boolean) {
  return useQuery({
    queryKey: accountKeys.devices,
    queryFn: () =>
      fetch("/api/account/devices").then((res) => answer<DeviceList>(res)),
    enabled,
  });
}

/** Send a change; the answer is the new state. After a refusal the state
 *  is read again, as the refusal may have ended the sign-in. */
async function change(path: string, body: object = {}): Promise<AccountStatus> {
  try {
    const status = await fetch(`/api/account/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then((res) => answer<AccountStatus>(res));
    queryClient.setQueryData(accountKeys.status, status);
    return status;
  } catch (err) {
    void queryClient.invalidateQueries({ queryKey: accountKeys.status });
    throw err;
  }
}

const forgetDevices = () =>
  queryClient.removeQueries({ queryKey: accountKeys.devices });

export const sendCode = (email: string) => change("code", { email });

export const signIn = (email: string, code: string) =>
  change("sign-in", { email, code }).then((status) => {
    forgetDevices();
    return status;
  });

export const signOut = () => change("sign-out").then(forgetDevices);

export const setRemoteControl = (enabled: boolean) =>
  change("remote-control", { enabled });

export const signOutDevice = (id: string) =>
  change("devices/sign-out", { id }).then(() =>
    queryClient.invalidateQueries({ queryKey: accountKeys.devices }),
  );
