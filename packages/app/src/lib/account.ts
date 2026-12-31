import { i18n, type MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { sha256 } from "@noble/hashes/sha2.js";
import { type Atom, createAtom } from "@tanstack/react-store";
import {
  type AccountApiError,
  type Computer,
  type ComputerList,
  type ConnectCredentialClaims,
  type Device,
  type DeviceList,
  type IssueCredentialRequest,
  type IssuedCredential,
  thinkiteUserAgent,
} from "@thinkite/protocol";
import { base64UrlToBytes, bytesToBase64Url } from "./base64";

// The Thinkite account on this phone: who is signed in, the computers they
// can reach, which of them the app is on, and the credentials that let it
// in. This file knows neither React nor Expo; `account-instance.ts` makes
// the app's one account out of it.
//
// A computer is in the account's list exactly while it is signed in to that
// account, so the list is the service's to say. The phone
// keeps the last one it read, to open straight into the last used computer
// without waiting for the network. The list never says whether a computer
// can be reached right now: only connecting to it does.

/** What can go wrong, in the terms the screens put it. */
export type AccountErrorCode =
  | "invalid_email"
  | "invalid_code"
  | "code_expired"
  | "sign_in_failed"
  | "too_many_attempts"
  | "rate_limited"
  | "too_many_mails"
  /** The computer is no longer in the account's list. */
  | "unknown_computer"
  /** The session ended: signed out from another device, or expired. */
  | "signed_out"
  /** The service did not answer, or answered with a fault of its own. */
  | "unreachable";

const MESSAGES: Record<AccountErrorCode, MessageDescriptor> = {
  invalid_email: msg`That doesn't look like an email address.`,
  invalid_code: msg`That code isn't right. Check it and try again.`,
  code_expired: msg`That code has expired. Send a new one.`,
  sign_in_failed: msg`Couldn't sign in. Try again.`,
  too_many_attempts: msg`Too many wrong codes. Send a new one.`,
  rate_limited: msg`Too many tries. Wait a minute, then try again.`,
  too_many_mails: msg`Too many codes. Try again in an hour.`,
  unknown_computer: msg`This computer is no longer in your account.`,
  signed_out: msg`You've been signed out. Sign in again.`,
  unreachable: msg`Couldn't reach Thinkite. Check your connection and try again.`,
};

export class AccountError extends Error {
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode) {
    super(i18n._(MESSAGES[code]));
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
  /** As Apple knows it. */
  appId: string;
  /** What the account's device list calls this phone. */
  deviceName: string;
  platform: "iOS" | "Android";
  /** Where a browser finds the app again. */
  appUrl: string;
  /** Shows a page until it goes to `appUrl`, and tells the whole address.
   *  Null if the user closed it. */
  browse: (url: string) => Promise<string | null>;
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
  const forget = async (notice: AccountNotice | null) => {
    session = null;
    listVersion += 1;
    credentials.clear();
    patch({ ...SIGNED_OUT, notice });
    await Promise.all([
      storage.delete(SESSION_KEY),
      storage.delete(COMPUTERS_KEY),
    ]);
  };

  // ---- the service

  const call = async (
    path: string,
    init: { method?: string; body?: unknown; token?: string } = {},
  ): Promise<Response> => {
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
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...(init.token === undefined
            ? {}
            : { authorization: `Bearer ${init.token}` }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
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
      const known = KNOWN[error ?? ""];
      if (known) throw new AccountError(known);
      console.warn(`[account] ${path}: ${res.status} ${error ?? ""}`);
      throw new AccountError("unreachable");
    }
    return res;
  };

  const openSession = async (
    way: "email-otp" | "browser",
    body: object,
  ): Promise<Session> => {
    const res = await call(`/api/auth/sign-in/${way}`, {
      method: "POST",
      body,
    });
    if (!res.ok) throw await signInError(res);
    const token = res.headers.get("set-auth-token");
    const { user } = (await res.json()) as {
      user?: { id: string; email: string };
    };
    if (!token || !user) throw new AccountError("unreachable");
    return { token, userId: user.id, email: user.email };
  };

  const enter = async (next: Session): Promise<void> => {
    await storage.set(SESSION_KEY, JSON.stringify(next));
    session = next;
    listVersion += 1;
    credentials.clear();
    // With the list in hand the app opens on the computer at once. If it
    // cannot be read now, the computers screen keeps trying.
    const computers = await readList().catch(() => null);
    if (session !== next) return; // signed out while reading it
    patch({
      ...SIGNED_OUT,
      user: { id: next.userId, email: next.email },
      notice: null,
    });
    if (computers !== null) await applyList(computers);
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
    const selected =
      computers.find((c) => c.publicKey === before.selected?.publicKey) ?? null;
    let notice = before.notice;
    if (before.selected !== null && selected === null)
      notice = { type: "computer_gone", name: before.selected.name };
    // It may be the one that was gone.
    else if (computers.length > (before.computers?.length ?? 0)) notice = null;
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
      const cached = parse<{
        computers: Computer[] | null;
        selected: string | null;
      }>(stored[1]);
      const computers = cached?.computers ?? null;
      patch({
        ready: true,
        user: { id: session.userId, email: session.email },
        computers,
        selected:
          computers?.find((c) => c.publicKey === cached?.selected) ?? null,
      });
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
      await enter(await openSession("email-otp", { email, otp: code }));
    },

    /** The browser comes back with a code, which gets a session only together
     *  with a secret that stays in the app. */
    async signInWith(provider: "apple" | "google"): Promise<void> {
      const [secret, state] = [newSecret(), newSecret()];
      const query = new URLSearchParams({
        back: options.appUrl,
        challenge: bytesToBase64Url(sha256(new TextEncoder().encode(secret))),
        state,
      });
      const end = await options.browse(
        `${origin}/v1/sign-in/${provider}?${query.toString()}`,
      );
      const told = new URLSearchParams(end?.split(/[?#]/)[1] ?? "");
      // The user changed their mind, here or there.
      if (end === null || CANCELLED.includes(told.get("error") ?? "")) return;
      const code = told.get("code");
      if (code === null || told.get("state") !== state)
        throw new AccountError("sign_in_failed");
      await enter(await openSession("browser", { code, secret }));
    },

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
      await callSignedIn("/v1/account", { method: "DELETE", body: { code } });
      if (session === old) await forget(null);
    },

    /** Hear from now on when somebody signs in to the account. */
    async setPushAddress(token: string): Promise<void> {
      await callSignedIn("/v1/push", {
        method: "PUT",
        body: { app: options.appId, token },
      });
    },

    /** Where the account is signed in. The id of a computer is its key. */
    async devices(): Promise<Device[]> {
      const res = await callSignedIn("/v1/devices");
      return ((await res.json()) as DeviceList).devices;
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

    /** Sign a device out of the account. */
    async remove(id: string): Promise<void> {
      await callSignedIn(`/v1/devices/${id}`, { method: "DELETE" });
      listVersion += 1;
      credentials.delete(id);
      const { computers, selected } = state.get();
      patch({
        computers: (computers ?? []).filter((c) => c.publicKey !== id),
        selected: selected?.publicKey === id ? null : selected,
      });
      await saveComputers();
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

const newSecret = () =>
  bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));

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

/** What Google and Apple say when the user does not want to. */
const CANCELLED = ["access_denied", "user_cancelled_authorize"];

/** The service's own refusals that the user can do something about. */
const KNOWN: Record<string, AccountErrorCode> = {
  unknown_computer: "unknown_computer",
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
    case "INVALID_CODE":
      return new AccountError("sign_in_failed");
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
