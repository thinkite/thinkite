import { type Atom, createAtom } from "@tanstack/react-store";
import {
  type AccountApiError,
  type Computer,
  type ComputerList,
  computerRegistrationMessage,
  type ConnectCredentialClaims,
  type Device,
  type DeviceList,
  type IssueCredentialRequest,
  type IssuedCredential,
  thinkiteUserAgent,
} from "@thinkite/protocol";
import { base64UrlToBytes } from "./base64";
import {
  type Asking,
  type Circle,
  createSharing,
  type DeviceKey,
  SharingError,
} from "./sharing";

// The Thinkite account on this phone: who is signed in, the computers they
// can reach, which of them the app is on, and the credentials that let it
// in. This file knows neither React nor Expo; `account-instance.ts` makes
// the app's one account out of it.
//
// A computer is in the account's list exactly while remote control is on
// for that account there, so the list is the service's to say. The phone
// keeps the last one it read, to open straight into the last used computer
// without waiting for the network. The list never says whether a computer
// can be reached right now: only connecting to it does.
//
// The user is only signed in once another device of theirs has let this one
// in, or if there is none (see sharing.ts). Until then there is a session,
// but `user` is null.

/** What can go wrong, in the terms the screens put it. */
export type AccountErrorCode =
  | "invalid_email"
  | "invalid_code"
  | "code_expired"
  | "too_many_attempts"
  | "rate_limited"
  | "too_many_mails"
  /** The computer is no longer in the account's list. */
  | "unknown_computer"
  /** The device that was let in shows another code. */
  | "wrong_code"
  | "not_asking"
  /** Another device changed the same at that moment. */
  | "outdated"
  /** The phone's clock is wrong. */
  | "clock"
  /** The session ended: signed out from another device, or expired. */
  | "signed_out"
  /** The service did not answer, or answered with a fault of its own. */
  | "unreachable";

const MESSAGES: Record<AccountErrorCode, string> = {
  invalid_email: "That doesn't look like an email address.",
  invalid_code: "That code isn't right. Check it and try again.",
  code_expired: "That code has expired. Send a new one.",
  too_many_attempts: "Too many wrong codes. Send a new one.",
  rate_limited: "Too many tries. Wait a minute, then try again.",
  too_many_mails: "Too many codes. Try again in an hour.",
  unknown_computer: "This computer is no longer in your account.",
  wrong_code: "That code isn't right. Enter the one that the device shows now.",
  not_asking:
    "This device isn't waiting any more. Get a new code on it, and enter that one.",
  outdated: "Another device changed something at the same time. Try again.",
  clock: "This phone's clock seems to be wrong. Set it, then try again.",
  signed_out: "You've been signed out. Sign in again.",
  unreachable: "Couldn't reach Thinkite. Check your connection and try again.",
};

export class AccountError extends Error {
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode) {
    super(MESSAGES[code]);
    this.name = "AccountError";
    this.code = code;
  }
}

/** Something that ended without the user doing it here. */
export type AccountNotice =
  | { type: "signed_out" }
  /** The computer the app was on left the list. */
  | { type: "computer_gone"; name: string };

export interface AccountState {
  /** The stored sign-in has been read; nothing else counts before. */
  ready: boolean;
  user: { id: string; email: string } | null;
  /** Another device has to let this phone in. The code is null once it is
   *  void. */
  joining: { email: string; code: string | null } | null;
  /** Devices that want to be let in. */
  waiting: readonly Asking[];
  /** The list as last read; null until this account's first read. */
  computers: readonly Computer[] | null;
  /** The computer the app is on; always one of `computers`. */
  selected: Computer | null;
  notice: AccountNotice | null;
}

export interface Storage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface AccountOptions {
  /** Origin of the account service. */
  serviceUrl: string;
  storage: Storage;
  appVersion: string;
  /** What the account's device list calls this phone. */
  deviceName: string;
  platform: "iOS" | "Android";
  device: () => Promise<DeviceKey>;
  circle: Circle;
  fetch?: typeof fetch;
  now?: () => number;
}

/** A connect credential and how long it is good for, on this clock. */
export interface HeldCredential {
  credential: string;
  /** When it was received, and for how long it was issued. Not the expiry
   *  the service names: the phone's clock may disagree with the service's. */
  receivedAt: number;
  lifetimeMs: number;
}

/** Where the account is signed in. */
export interface AccountDevice extends Omit<Device, "createdAt"> {
  /** Null for apps that are too old to share keys. */
  publicKey: string | null;
  /** Null for one that has the key, but is signed out. */
  createdAt: string | null;
  /** Whether it was let in. */
  isIn: boolean;
}

interface Session {
  token: string;
  userId: string;
  email: string;
}

const SESSION_KEY = "thinkite_account_v1";
const COMPUTERS_KEY = "thinkite_computers_v1";
const REQUEST_TIMEOUT_MS = 10_000;
/** A held credential is good for another connection while this much of it
 *  is left. */
const CREDENTIAL_REUSE_MS = 2 * 60_000;

const SIGNED_OUT = {
  user: null,
  joining: null,
  waiting: [],
  computers: null,
  selected: null,
} satisfies Partial<AccountState>;

export type Account = ReturnType<typeof createAccount>;

export function createAccount(options: AccountOptions) {
  const { storage } = options;
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const origin = new URL(options.serviceUrl).origin;

  const state: Atom<AccountState> = createAtom<AccountState>({
    ready: false,
    ...SIGNED_OUT,
    notice: null,
  });
  const patch = (next: Partial<AccountState>) =>
    state.set((s) => ({ ...s, ...next }));

  let session: Session | null = null;
  /** Counts changes to the list made here, so that a read that was under
   *  way meanwhile does not undo them. */
  let listVersion = 0;
  /** Counts the times this phone asked to be let in. Only the last counts. */
  let question = 0;
  const credentials = new Map<string, HeldCredential>();

  // ---- the phone's storage

  const saveComputers = () => {
    const { computers, selected } = state.get();
    return storage
      .set(
        COMPUTERS_KEY,
        JSON.stringify({ computers, selected: selected?.publicKey ?? null }),
      )
      .catch((err: unknown) => {
        // Only a cache: the next launch reads the list again.
        console.warn("[account] list not saved:", err);
      });
  };

  /** Forget the sign-in on this phone. */
  const forget = async (notice: AccountNotice | null, isDeleted = false) => {
    const account = session?.userId;
    session = null;
    question += 1;
    listVersion += 1;
    credentials.clear();
    patch({ ...SIGNED_OUT, notice });
    await Promise.all([
      storage.delete(SESSION_KEY),
      storage.delete(COMPUTERS_KEY),
      account && sharing.end(account, isDeleted),
    ]);
  };

  // ---- the service

  const call = async (
    path: string,
    init: {
      method?: string;
      body?: unknown;
      /** The body as it is sent, if it was signed. */
      text?: string;
      token?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> => {
    const text =
      init.body === undefined ? init.text : JSON.stringify(init.body);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await request(`${origin}${path}`, {
        method: init.method ?? "GET",
        // The token is the sign-in. A cookie iOS kept from an earlier
        // answer must not speak for another account.
        credentials: "omit",
        headers: {
          origin,
          "user-agent": thinkiteUserAgent({
            version: options.appVersion,
            platform: options.platform,
            deviceName: options.deviceName,
          }),
          ...(text ? { "content-type": "application/json" } : {}),
          ...(init.token === undefined
            ? {}
            : { authorization: `Bearer ${init.token}` }),
          ...init.headers,
        },
        ...(text ? { body: text } : {}),
        signal: abort.signal,
      });
    } catch {
      throw new AccountError("unreachable");
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429) {
      const { code, error } = (await res.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
      };
      const isMail = code === "TOO_MANY_MAILS" || error === "too_many_mails";
      throw new AccountError(isMail ? "too_many_mails" : "rate_limited");
    }
    if (res.status >= 500) throw new AccountError("unreachable");
    return res;
  };

  /** A call as the signed-in user. A refused session ends the sign-in
   *  here too. */
  const callSignedIn = async (
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> => {
    const current = session;
    if (current === null) throw new AccountError("signed_out");
    const res = await call(path, { ...init, token: current.token });
    // Unless the sign-in changed while the answer was on its way.
    if (session !== current) throw new AccountError("signed_out");
    if (res.status === 401) {
      await forget({ type: "signed_out" });
      throw new AccountError("signed_out");
    }
    if (!res.ok) {
      const { error } = (await res
        .json()
        .catch(() => ({}))) as Partial<AccountApiError>;
      if (error === "unknown_computer") throw new AccountError(error);
      if (error && error in CODE_PROBLEMS)
        throw new AccountError(CODE_PROBLEMS[error]!);
      console.warn(`[account] ${path}: ${res.status} ${error ?? ""}`);
      throw new AccountError("unreachable");
    }
    return res;
  };

  /** Whether the service said that this phone is in no account any more. */
  const isSignedOut = async (res: Response) =>
    res.status === 401 &&
    (
      (await res
        .clone()
        .json()
        .catch(() => ({}))) as Partial<AccountApiError>
    ).error === "unauthenticated";

  const sharing = createSharing({
    storage,
    circle: options.circle,
    device: options.device,
    name: options.deviceName,
    now,
    async send(path, init) {
      const res = await call(path, init);
      if (res.ok || res.status === 404 || res.status === 409) return res;
      if (await isSignedOut(res)) {
        await forget({ type: "signed_out" });
        throw new AccountError("signed_out");
      }
      const { error } = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      if (error && error in CODE_PROBLEMS)
        throw new AccountError(CODE_PROBLEMS[error]!);
      if (res.status === 401) throw new AccountError("clock");
      console.warn(`[account] ${path}: ${res.status} ${error ?? ""}`);
      throw new AccountError("unreachable");
    },
  });
  /** What went wrong, in our terms. */
  const told = (err: unknown) =>
    err instanceof SharingError ? new AccountError(err.code) : err;

  const verifyCode = async (email: string, code: string): Promise<Session> => {
    const res = await call("/api/auth/sign-in/email-otp", {
      method: "POST",
      body: { email, otp: code },
    });
    if (!res.ok) throw await signInError(res);
    const token = res.headers.get("set-auth-token");
    const { user } = (await res.json()) as {
      user?: { id: string; email: string };
    };
    if (!token || !user) throw new AccountError("unreachable");
    return { token, userId: user.id, email: user.email };
  };

  /** End a session on the service. The phone is done with it either way. */
  const endSession = (token: string) =>
    call("/api/auth/sign-out", { method: "POST", body: {}, token }).then(
      () => undefined,
      () => undefined,
    );

  // ---- the list

  /** Take in the list as the service has it now. */
  const applyList = async (computers: readonly Computer[]) => {
    const before = state.get();
    let selected =
      computers.find((c) => c.publicKey === before.selected?.publicKey) ?? null;
    let notice = before.notice;
    if (before.selected !== null && selected === null)
      notice = { type: "computer_gone", name: before.selected.name };
    // The account's first computer is the one to be on. Not the last one
    // left, though: the user was on another a moment ago.
    if (
      before.selected === null &&
      (before.computers ?? []).length === 0 &&
      computers.length === 1
    )
      selected = computers[0] as Computer;
    if (selected !== null) notice = null;
    patch({ computers, selected, notice });
    await saveComputers();
  };

  const readList = async (): Promise<Computer[]> => {
    const res = await callSignedIn("/v1/computers");
    return ((await res.json()) as ComputerList).computers;
  };

  const refresh = async (): Promise<void> => {
    const version = listVersion;
    const computers = await readList();
    if (version === listVersion) await applyList(computers);
  };

  // ---- being let in

  /** The user is signed in for good. */
  const arrive = async (current: Session) => {
    // With the list in hand the app opens on the computer at once. If it
    // cannot be read now, the computers screen keeps trying.
    const computers = await readList().catch(() => null);
    if (session !== current) return; // signed out while reading it
    question += 1;
    patch({
      user: { id: current.userId, email: current.email },
      joining: null,
      notice: null,
    });
    if (computers !== null) await applyList(computers);
  };

  /** Shows a code until another device has let this phone in. */
  const join = async (current: Session) => {
    const mine = ++question;
    const isOpen = () => session === current && question === mine;
    const show = (code: string | null) =>
      patch({ joining: { email: current.email, code } });
    let isIn = false;
    try {
      isIn = await sharing.join(current.userId, show, isOpen);
    } catch (err) {
      console.warn("[account] not let in:", err);
    }
    if (!isOpen()) return;
    if (isIn) await arrive(current);
    else show(null);
  };

  /** Whether this phone was let in. If not, the user is not signed in yet. */
  const look = async (current: Session): Promise<boolean> => {
    const { isIn, waiting } = await sharing.sync(current.userId);
    if (session !== current) return false;
    if (isIn) {
      patch({ waiting });
      return true;
    }
    if (state.get().joining === null) {
      listVersion += 1;
      credentials.clear();
      patch({ ...SIGNED_OUT, joining: { email: current.email, code: null } });
    }
    return false;
  };

  /** Puts this phone among the devices of the account. */
  const introduce = async ({ token, userId }: Session) => {
    const { publicKey, ...body } = await sharing.introduction((proof) =>
      computerRegistrationMessage({ userId, ...proof }),
    );
    const res = await call(`/v1/devices/${publicKey}`, {
      method: "PUT",
      body,
      token,
    });
    if (!res.ok) {
      const { error } = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new AccountError(
        error === "invalid_proof" ? "clock" : "unreachable",
      );
    }
    await sharing.begin(userId);
  };

  /** Work that only counts as long as somebody is signed in. */
  const inAccount = async <T>(work: (current: Session) => Promise<T>) => {
    if (session === null) throw new AccountError("signed_out");
    try {
      return await work(session);
    } catch (err) {
      throw told(err);
    }
  };

  /** The user took a device out, so it is no news that it is gone. */
  const drop = async (publicKey: string) => {
    listVersion += 1;
    credentials.delete(publicKey);
    const { computers, selected, waiting } = state.get();
    patch({
      computers: (computers ?? []).filter((c) => c.publicKey !== publicKey),
      selected: selected?.publicKey === publicKey ? null : selected,
      waiting: waiting.filter((one) => one.publicKey !== publicKey),
    });
    await saveComputers();
  };

  return {
    state: state as Pick<Atom<AccountState>, "get" | "subscribe">,

    /** Read the stored sign-in. */
    async load(): Promise<void> {
      let stored: [string | null, string | null] = [null, null];
      for (let attempt = 0; ; attempt++) {
        try {
          stored = await Promise.all([
            storage.get(SESSION_KEY),
            storage.get(COMPUTERS_KEY),
          ]);
          break;
        } catch (err) {
          // The keychain can be briefly out of reach (a locked phone).
          // Being asked to sign in again over that would be wrong.
          console.warn("[account] stored sign-in not read:", err);
          if (attempt === 4) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      session = parse<Session>(stored[0]);
      if (session === null) {
        patch({ ready: true });
        return;
      }
      const { userId, email } = session;
      const isIn = await sharing.isIn(userId);
      if (isIn === false) {
        patch({ ready: true, joining: { email, code: null } });
        return;
      }
      const cached = parse<{
        computers: Computer[] | null;
        selected: string | null;
      }>(stored[1]);
      const computers = cached?.computers ?? null;
      patch({
        ready: true,
        user: { id: userId, email },
        computers,
        selected:
          computers?.find((c) => c.publicKey === cached?.selected) ?? null,
      });
    },

    /** Hear what changed while the app was away: whether this phone was let
     *  in, who else wants to be, and which computers there are. */
    async resume(): Promise<void> {
      const current = session;
      if (current === null) return;
      // Somebody who signed in with an older app has yet to be let in.
      if ((await sharing.isIn(current.userId)) === undefined)
        await introduce(current);
      if (!(await look(current))) {
        if (session === current && !state.get().joining?.code)
          void join(current);
      } else if (state.get().user === null) await arrive(current);
      else await refresh();
    },

    /** Email a sign-in code. */
    async sendCode(email: string): Promise<void> {
      const res = await call("/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        body: { email, type: "sign-in" },
      });
      if (!res.ok) throw await signInError(res);
    },

    async signIn(email: string, code: string): Promise<void> {
      const next = await verifyCode(email, code);
      try {
        await introduce(next);
      } catch (err) {
        await endSession(next.token);
        throw err;
      }
      await storage.set(SESSION_KEY, JSON.stringify(next));
      session = next;
      listVersion += 1;
      credentials.clear();
      patch({ notice: null });
      // The user can go on without an answer: the next step has a button to
      // ask again.
      const isIn = await look(next).catch(() => false);
      if (session !== next) return;
      if (isIn) return arrive(next);
      patch({ joining: { email: next.email, code: null } });
      void join(next);
    },

    /** Another code for the other devices, once the last one is void. */
    async newJoinCode(): Promise<void> {
      await inAccount(async (current) => {
        if (await look(current)) await arrive(current);
        else void join(current);
      });
    },

    /** Email the code that `startOver` needs. */
    sendStartOverCode: (): Promise<void> =>
      inAccount(() => sharing.mailStartOver()),

    /** For somebody who has no device left that could let this one in. Signs
     *  all others out. */
    startOver: (code: string): Promise<void> =>
      inAccount(async (current) => {
        await sharing.startOver(current.userId, code);
        await arrive(current);
      }),

    /** Look whether a device wants to be let in. */
    checkWaiting: (): Promise<void> =>
      inAccount(async (current) => void (await look(current))),

    /** Let in a device that shows this code. */
    letIn: (publicKey: string, code: string): Promise<void> =>
      inAccount(async (current) => {
        try {
          await sharing.approve(current.userId, publicKey, code);
        } finally {
          await look(current).catch(() => undefined);
        }
      }),

    /** Where the account is signed in. */
    devices: (): Promise<AccountDevice[]> =>
      inAccount(async ({ userId }) => {
        const res = await callSignedIn("/v1/devices");
        const { devices } = (await res.json()) as {
          devices: Array<
            DeviceList["devices"][number] & { publicKey: string | null }
          >;
        };
        const members = await sharing.members(userId);
        const isIn = (key: string | null) =>
          members.some((member) => member.publicKey === key);
        const isListed = (key: string) =>
          devices.some((device) => device.publicKey === key);
        return [
          ...devices.map((one) => ({ ...one, isIn: isIn(one.publicKey) })),
          // It keeps its place for when it comes back.
          ...members
            .filter((member) => !isListed(member.publicKey))
            .map(({ publicKey, name }) => ({
              id: publicKey,
              publicKey,
              name,
              platform: null,
              createdAt: null,
              current: false,
              isIn: true,
            })),
        ];
      }),

    /** Sign a device out. */
    removeDevice: ({
      id,
      publicKey,
    }: Pick<AccountDevice, "id" | "publicKey">): Promise<void> =>
      inAccount(async ({ userId }) => {
        if (publicKey === null) {
          await callSignedIn(`/v1/devices/${id}`, { method: "DELETE" });
          return;
        }
        await sharing.remove(userId, publicKey);
        await drop(publicKey);
      }),

    async signOut(): Promise<void> {
      const ended = session;
      await forget(null);
      if (ended !== null) await endSession(ended.token);
    },

    /** Email the code that deleting the account needs. */
    async sendDeleteCode(): Promise<void> {
      await callSignedIn("/v1/account/delete-code", {
        method: "POST",
        body: {},
      });
    },

    /**
     * Delete the account, with a code sent to its address for just that: it
     * is the proof that whoever holds the phone may do this.
     */
    async deleteAccount(code: string): Promise<void> {
      const old = session;
      if (old === null) throw new AccountError("signed_out");
      await callSignedIn("/v1/account", { method: "DELETE", body: { code } });
      if (session === old) await forget(null, true);
    },

    /** Read the list again. */
    refresh,

    /** Rejects when the service can't be reached, as when the phone is
     *  offline. It reads nothing from the database there, so it can be
     *  called often without keeping that awake. */
    async ping(): Promise<void> {
      await call("/health");
    },

    /** Go to a computer in the list, or (null) back to choosing one. */
    async select(publicKey: string | null): Promise<void> {
      const { computers } = state.get();
      patch({
        selected: computers?.find((c) => c.publicKey === publicKey) ?? null,
        notice: null,
      });
      await saveComputers();
    },

    /** Switch off the remote control of a computer. Only switching it on
     *  there brings it back. For those that are too old to be let in; others
     *  are signed out with `removeDevice`. */
    async remove(publicKey: string): Promise<void> {
      await callSignedIn(`/v1/computers/${publicKey}`, { method: "DELETE" });
      await drop(publicKey);
    },

    /**
     * A credential for connecting to a computer: the one held while it has
     * time left (so a reconnect needs no service), else a new one. `fresh`
     * always asks for a new one.
     */
    async credential(
      host: string,
      client: string,
      { fresh = false }: { fresh?: boolean } = {},
    ): Promise<HeldCredential> {
      const held = credentials.get(host);
      if (
        !fresh &&
        held !== undefined &&
        held.receivedAt + held.lifetimeMs - now() > CREDENTIAL_REUSE_MS &&
        held.receivedAt <= now()
      )
        return held;
      let issued: IssuedCredential;
      try {
        const res = await callSignedIn("/v1/credentials", {
          method: "POST",
          body: { host, client } satisfies IssueCredentialRequest,
        });
        issued = (await res.json()) as IssuedCredential;
      } catch (err) {
        // The list is out of date: the computer has left it.
        if (err instanceof AccountError && err.code === "unknown_computer")
          await refresh().catch(() => undefined);
        throw err;
      }
      const next: HeldCredential = {
        credential: issued.credential,
        receivedAt: now(),
        lifetimeMs: lifetimeOf(issued.credential),
      };
      credentials.set(host, next);
      return next;
    },

    /** The computer refused what `credential` gave: do not offer it again. */
    dropCredential(host: string): void {
      credentials.delete(host);
    },
  };
}

function parse<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** How long a credential was issued for, from its own claims. */
function lifetimeOf(credential: string): number {
  const payload = credential.split(".")[1] ?? "";
  const { iat, exp } = JSON.parse(
    new TextDecoder().decode(base64UrlToBytes(payload)),
  ) as ConnectCredentialClaims;
  return (exp - iat) * 1000;
}

/** What can be wrong with a code to delete the account. */
const CODE_PROBLEMS: Record<string, AccountErrorCode> = {
  wrong_code: "invalid_code",
  code_expired: "code_expired",
  too_many_attempts: "too_many_attempts",
};

/** Better Auth's refusal of an address or a code. */
async function signInError(res: Response): Promise<AccountError> {
  const { code } = (await res.json().catch(() => ({}))) as { code?: string };
  switch (code) {
    case "INVALID_OTP":
      return new AccountError("invalid_code");
    case "OTP_EXPIRED":
      return new AccountError("code_expired");
    case "TOO_MANY_ATTEMPTS":
      return new AccountError("too_many_attempts");
    case "INVALID_EMAIL":
    case "VALIDATION_ERROR":
      return new AccountError("invalid_email");
    default:
      console.warn(`[account] sign-in refused: ${res.status} ${code ?? ""}`);
      return new AccountError("unreachable");
  }
}
