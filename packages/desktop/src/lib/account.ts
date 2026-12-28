import { useQuery } from "@tanstack/react-query";
import { createAtom } from "@tanstack/store";
import type { Device } from "@thinkite/protocol";
import { queryClient } from "./query";
import { SERVER_URL, server } from "./server";

// The Thinkite account that this Mac is in. The server has the sign-in, and
// `thinkite login` in a terminal is the same one: the sidebar's account
// button, the sign-in dialog and Settings → Account show what it says.

export interface AccountStatus {
  /** Null also while another device has to let this Mac in: only then is the
   *  user done signing in. */
  user: { email: string } | null;
  remoteControl: {
    enabled: boolean;
    /** False while enabled: the listener did not start. */
    listening: boolean;
  };
  /** Null while signed out. */
  sharing: {
    /** `waiting`: another device has to let this Mac in. */
    state: "waiting" | "in";
    /** Whose keys they are, also while `user` is null. */
    email: string;
    /** For the user to enter on another device. */
    code: string | null;
    waiting: Asking[];
    offers: Offer[];
  } | null;
  /** Something ended without the user doing it here. */
  notice: "removed_elsewhere" | "signed_out_elsewhere" | null;
}

/** A device that wants to be let in. */
export interface Asking {
  publicKey: string;
  name: string;
  /** Another one each time it asks. */
  request: string;
}

/** A provider that is only on this Mac. It is not used while the user is
 *  signed in, but could move into the account. */
export interface Offer {
  id: string;
  name: string;
  /** Of one that was added by its address. */
  url: string | null;
  /** It would take the place of what the account has. */
  isUpdate: boolean;
}

/** Where the account is signed in. */
export interface AccountDevice {
  id: string;
  /** Null for apps that are too old to share keys. */
  publicKey: string | null;
  name: string | null;
  platform: Device["platform"];
  /** When it signed in; null for one that has the keys, but is signed out. */
  createdAt: string | null;
  current: boolean;
  /** Whether it has the keys of the account; null if this Mac does not know,
   *  because it does not have them either. */
  isIn: boolean | null;
}

/** What the server says, as far as it is needed here. */
interface Circle {
  state: "signedOut" | "waiting" | "in";
  email: string | null;
  code: string | null;
  waiting: Asking[];
  offers: Offer[];
  wasTurnedOut: boolean;
}
interface Remote {
  ownerID: string | null;
  listening: boolean;
  wasRemoved: boolean;
}

const MESSAGES: Record<string, string> = {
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
  too_many_mails: "Too many codes. Try again in an hour.",
  signed_out: "You were signed out. Sign in again.",
  clock: "This Mac's clock seems to be wrong. Set it, then try again.",
};
const UNREACHABLE =
  "Couldn't reach the account service. Check your connection and try again.";

/** Whether the sign-in dialog is open. It goes on where signing in stopped. */
export const signInOpen = createAtom(false);

/** The device that the user is asked to let in. */
export const letInOpen = createAtom<Pick<Asking, "publicKey" | "name"> | null>(
  null,
);

export const accountKeys = {
  status: ["account", "status"] as const,
  devices: ["account", "devices"] as const,
};

async function ask<T>(method: string, path: string, body?: object): Promise<T> {
  const res = await server.ask(`${SERVER_URL}/api/experimental/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (res.status === 204) return undefined as T;
  const told = (await res.json().catch(() => ({}))) as T & { kind?: string };
  if (!res.ok) throw new Error(MESSAGES[told.kind ?? ""] ?? UNREACHABLE);
  return told;
}

export function statusOf(circle: Circle, remote: Remote): AccountStatus {
  const { state, email, code, waiting, offers } = circle;
  return {
    user: state === "in" ? { email: email ?? "" } : null,
    remoteControl: {
      enabled: remote.ownerID !== null,
      listening: remote.listening,
    },
    sharing:
      state === "signedOut"
        ? null
        : { state, email: email ?? "", code, waiting, offers },
    notice: circle.wasTurnedOut
      ? "signed_out_elsewhere"
      : remote.wasRemoved
        ? "removed_elsewhere"
        : null,
  };
}

/** Whether the user is asked which providers move into the account. Opens by
 *  itself each time this Mac gets in. */
export const moveOpen = createAtom(false);
let wasIn: boolean | null = null;

const status = {
  queryKey: accountKeys.status,
  queryFn: async () => {
    const [circle, remote] = await Promise.all([
      ask<Circle>("GET", "circle"),
      ask<Remote>("GET", "remote"),
    ]);
    const isIn = circle.state === "in";
    if (wasIn === false && isIn && circle.offers.length > 0) moveOpen.set(true);
    wasIn = isIn;
    return statusOf(circle, remote);
  },
};

/** The account's state. It can change without the window (`thinkite login`,
 *  a phone removes this Mac), so it is read again now and then. */
export function useAccount(refetchInterval = 30_000): AccountStatus | null {
  return useQuery({ ...status, refetchInterval }).data ?? null;
}

/** The server says that something changed. */
export const rereadAccount = () =>
  queryClient.invalidateQueries({ queryKey: accountKeys.status });

/** Where the account is signed in. */
export function useDevices(enabled: boolean) {
  return useQuery({
    queryKey: accountKeys.devices,
    queryFn: () => ask<AccountDevice[]>("GET", "circle/device"),
    enabled,
  });
}

/** Send a change; the answer is the new state. After a refusal the state
 *  is read again, as the refusal may have ended the sign-in. */
async function change(
  method: string,
  path: string,
  body?: object,
): Promise<AccountStatus> {
  try {
    await ask(method, path, body);
  } catch (err) {
    void rereadAccount();
    throw err;
  }
  // Not an answer that was on its way before.
  await queryClient.cancelQueries({ queryKey: accountKeys.status });
  return queryClient.fetchQuery({ ...status, staleTime: 0 });
}

const forgetDevices = () =>
  queryClient.removeQueries({ queryKey: accountKeys.devices });

export const sendCode = (email: string) =>
  ask("POST", "circle/mail", { email });

export const signIn = (email: string, code: string) =>
  change("PUT", "circle", { email, code }).then((status) => {
    forgetDevices();
    return status;
  });

export const signOut = () => change("DELETE", "circle").then(forgetDevices);

export const setRemoteControl = (enabled: boolean) =>
  change(enabled ? "PUT" : "DELETE", "remote");

const rereadDevices = () =>
  queryClient.invalidateQueries({ queryKey: accountKeys.devices });

export const removeDevice = (device: Pick<AccountDevice, "id" | "publicKey">) =>
  change("DELETE", `circle/device/${device.publicKey ?? device.id}`).then(
    rereadDevices,
  );

export const letIn = (publicKey: string, code: string) =>
  change("POST", "circle/approve", { publicKey, code }).then(rereadDevices);

/** Look now whether a device wants to be let in. */
export const checkAccount = () => change("POST", "circle/sync");

export const newJoinCode = () => change("POST", "circle/code");

/** Emails the code that `startOver` needs. */
export const sendStartOverCode = () => ask("POST", "circle/start-over/mail");

/** Moves these providers of this Mac into the account. */
export const moveProviders = (providers: string[]) =>
  change("POST", "circle/provider", { providers });

/** Signs all other devices out. */
export const startOver = (code: string) =>
  change("POST", "circle/start-over", { code }).then(rereadDevices);
