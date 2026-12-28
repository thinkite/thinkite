import { useQuery } from "@tanstack/react-query";
import { createAtom } from "@tanstack/store";
import type { Device } from "@thinkite/protocol";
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
  };
  sharing: {
    /** `waiting`: another device has to let this Mac in. `leftBehind`:
     *  somebody started over, and this Mac goes on with the keys it has. */
    state: "waiting" | "in" | "leftBehind";
    /** For the user to enter on another device. */
    code: string | null;
    waiting: Asking[];
  } | null;
  notice: "removed_elsewhere" | "signed_out_elsewhere" | null;
}

/** A device that wants to be let in. */
export interface Asking {
  publicKey: string;
  name: string;
  /** Another one each time it asks. */
  request: string;
}

/** Must match server/account's AccountDevice. */
export interface AccountDevice {
  sessionId: string | null;
  publicKey: string | null;
  name: string | null;
  platform: Device["platform"];
  createdAt: string | null;
  current: boolean;
  isIn: boolean | null;
}

/** Must match server/account's AccountErrorCode. */
type AccountErrorCode =
  | "invalid_email"
  | "invalid_code"
  | "code_expired"
  | "too_many_attempts"
  | "rate_limited"
  | "too_many_computers"
  | "wrong_code"
  | "not_asking"
  | "too_many_codes"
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
  wrong_code: "That code isn't right. Enter the one that the device shows now.",
  not_asking:
    "This device isn't waiting any more. Get a new code on it, and enter that one.",
  too_many_codes: "Too many wrong codes. Try again in 15 minutes.",
  signed_out: "You were signed out. Sign in again.",
  unavailable: "Remote control isn't available right now.",
  unreachable:
    "Couldn't reach the account service. Check your connection and try again.",
};

/** The sign-in dialog: closed, or where it starts. `join` is the last step,
 *  which also opens by itself while it is still to do. */
export const signInOpen = createAtom<false | "email" | "join">(false);

/** The device that the user is asked to let in. */
export const letInOpen = createAtom<Pick<Asking, "publicKey" | "name"> | null>(
  null,
);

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
      fetch("/api/account/devices").then((res) => answer<AccountDevice[]>(res)),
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

const rereadDevices = () =>
  queryClient.invalidateQueries({ queryKey: accountKeys.devices });

export const removeDevice = ({
  sessionId,
  publicKey,
}: Pick<AccountDevice, "sessionId" | "publicKey">) =>
  change("devices/remove", { sessionId, publicKey }).then(rereadDevices);

export const letIn = (publicKey: string, code: string) =>
  change("devices/approve", { publicKey, code }).then(rereadDevices);

/** Look now whether a device wants to be let in. */
export const checkAccount = () => change("check");

export const newJoinCode = () => change("sharing/code");

export const startOver = () => change("sharing/start-over").then(rereadDevices);
