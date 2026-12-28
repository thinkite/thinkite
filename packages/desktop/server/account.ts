// The Thinkite account on this Mac: who is signed in, and whether their
// other devices may reach this computer.
//
// Everything that touches the account service happens here, in the main
// process; the window only sees what `status()` says (src/lib/account.ts)
// and never holds the session token.
//
// Two places know whether remote control is on. The server does the
// listening and is what actually lets devices in; the service's list of
// computers is what a phone shows. The rule that ties them: this computer
// is in the account's list exactly while remote control is on for that
// account here. So
//
//   - switching on lists it, then listens; switching off stops listening
//     first, then unlists;
//   - signing out stops listening but leaves it listed, and signing in
//     again turns remote control back on if it still is;
//   - removed from the list elsewhere (a phone), it stops listening, and
//     only the switch here puts it back.
//
// The devices of an account also share their API keys. This computer takes
// part as long as somebody is signed in; until another device lets it in, it
// uses its own keys. The server does that (thinkite/sharing.ts).

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  type AccountApiError,
  type ComputerKind,
  type ComputerList,
  type Device,
  type RegisterComputerRequest,
  thinkiteUserAgent,
} from "@thinkite/protocol";
import type { RemoteControl } from "./thinkite/remote-control.ts";
import {
  type Asking,
  type Sharing,
  SharingError,
  type SharingView,
} from "./thinkite/sharing.ts";

/** What can go wrong, for the window to put into words. */
export type AccountErrorCode =
  | "invalid_email"
  | "invalid_code"
  | "code_expired"
  | "too_many_attempts"
  | "rate_limited"
  | "too_many_computers"
  /** Not the code that the other device shows. */
  | "wrong_code"
  /** The other device stopped waiting: its code is only good for minutes. */
  | "not_asking"
  /** Too many codes for one device. */
  | "too_many_codes"
  /** The session ended: signed out from another device, or expired. */
  | "signed_out"
  /** The server on this computer did not answer. */
  | "unavailable"
  /** The service did not answer, or answered with a fault of its own. */
  | "unreachable";

export class AccountError extends Error {
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface AccountStatus {
  /** Null also while another device has to let this computer in: only then
   *  is the user done signing in. */
  user: { email: string } | null;
  remoteControl: {
    /** Whether the server answers, which it does unless it won't start. */
    available: boolean;
    enabled: boolean;
    /** False while enabled: the listener did not start. */
    listening: boolean;
  };
  /** Null while this computer takes no part, or cannot say. */
  sharing: {
    state: Exclude<SharingView["state"], "signedOut">;
    /** Whose keys they are, also while `user` is null. */
    email: string;
    /** What the user enters on another device to let this one in. */
    code: string | null;
    /** Devices that want to be let in. */
    waiting: Asking[];
  } | null;
  /** Something ended without the user doing it here; null once they act. */
  notice: "removed_elsewhere" | "signed_out_elsewhere" | null;
}

/** A place where the account is: a sign-in, a computer that `thinkite login`
 *  put in, or both. */
export interface AccountDevice {
  /** Ends its sign-in, if it has one. */
  sessionId: string | null;
  /** Null for apps that are too old to share keys. */
  publicKey: string | null;
  name: string | null;
  platform: Device["platform"];
  /** When it signed in; null if nobody can say. */
  createdAt: string | null;
  current: boolean;
  /** Whether it has the keys of the account; null if this computer does not
   *  know, because it does not have them either. */
  isIn: boolean | null;
}

/** Seals the session token for the disk (Electron's safeStorage). */
export interface Vault {
  seal(text: string): Promise<string>;
  open(sealed: string): Promise<string>;
}

export interface AccountOptions {
  /** $THINKITE_HOME, where the session is kept. */
  home: string;
  /** Origin of the account service. */
  serviceUrl: string;
  /** Remote control on this computer. */
  host: RemoteControl;
  sharing: Sharing;
  vault: Vault;
  appVersion: string;
  computerName: () => Promise<string>;
  computerKind: () => Promise<ComputerKind>;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

interface Session {
  token: string;
  sealedToken: string;
  userId: string;
  email: string;
}

interface CallInit {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  token?: string;
  signal?: AbortSignal;
}

const FILE_NAME = "account.json";
const REQUEST_TIMEOUT_MS = 10_000;
/** Well over the five minutes after which the service's idle database goes
 *  to sleep, or one computer would keep it awake for good. Access does not
 *  wait for this check: once a computer is off the list, the credentials
 *  for it run out within ten minutes. */
const SYNC_INTERVAL_MS = 30 * 60_000;

interface AccountFile {
  version: 1;
  session: { sealedToken: string; userId: string; email: string } | null;
  /** Accounts whose list may still hold this computer though remote
   *  control is off: the service has yet to confirm the removal. */
  unlist: string[];
}

export type Account = ReturnType<typeof createAccount>;

export function createAccount(options: AccountOptions) {
  const { home, vault } = options;
  const request = options.fetch ?? fetch;
  const log = options.log ?? (() => {});
  const path = join(home, FILE_NAME);

  let session: Session | null = null;
  let unlist = new Set<string>();
  let notice: AccountStatus["notice"] = null;
  let timer: NodeJS.Timeout | null = null;

  /** The server, whose failures all mean the same to the user. */
  const onHost = async <T>(ask: Promise<T>): Promise<T> => {
    try {
      return await ask;
    } catch (err) {
      log(String(err));
      throw new AccountError("unavailable");
    }
  };
  const host = {
    status: () => onHost(options.host.status()),
    enable: (userId: string) => onHost(options.host.enable(userId)),
    disable: () => onHost(options.host.disable()),
    signRegistration: (userId: string) =>
      onHost(options.host.signRegistration(userId)),
  };

  /** What can go wrong with a code is for the user; the rest is not. */
  const onSharing = async <T>(ask: Promise<T>): Promise<T> => {
    try {
      return await ask;
    } catch (err) {
      const kind = err instanceof SharingError ? err.kind : null;
      log(`shared keys: ${err}`);
      switch (kind) {
        case "wrong_code":
        case "not_asking":
          throw new AccountError(kind);
        case "malformed_code":
          throw new AccountError("wrong_code");
        case "too_many_attempts":
          throw new AccountError("too_many_codes");
        case "signed_out":
          throw new AccountError("signed_out");
        default:
          throw new AccountError("unreachable");
      }
    }
  };

  // ---- the file

  const save = () => {
    if (session === null && unlist.size === 0) {
      rmSync(path, { force: true });
      return;
    }
    const file: AccountFile = {
      version: 1,
      session: session && {
        sealedToken: session.sealedToken,
        userId: session.userId,
        email: session.email,
      },
      unlist: [...unlist],
    };
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  };

  const load = async () => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return; // never signed in
    }
    try {
      const file = JSON.parse(raw) as AccountFile;
      if (file.version !== 1) throw new Error(`version ${file.version}`);
      unlist = new Set(file.unlist);
      if (file.session) {
        session = {
          token: await vault.open(file.session.sealedToken),
          sealedToken: file.session.sealedToken,
          userId: file.session.userId,
          email: file.session.email,
        };
      }
    } catch (err) {
      // Unreadable (a home copied from another Mac, say): signed out.
      session = null;
      log(`stored sign-in is unusable: ${err}`);
    }
  };

  // ---- one step at a time

  // Steps that change the sign-in or the switch run in call order. The
  // background check gives way to the user: switching off must not wait
  // for a slow network.
  let tail: Promise<unknown> = Promise.resolve();
  let backgroundCheck: AbortController | null = null;
  const serialize = <T>(step: () => Promise<T>): Promise<T> => {
    const run = tail.then(step);
    tail = run.catch(() => undefined);
    return run;
  };
  const userStep = <T>(step: () => Promise<T>): Promise<T> => {
    backgroundCheck?.abort();
    return serialize(step);
  };

  // ---- the service

  const call = async (path: string, init: CallInit = {}): Promise<Response> => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await request(new URL(path, options.serviceUrl), {
        method: init.method ?? "GET",
        headers: {
          // Node's fetch marks requests `sec-fetch-mode: cors` as a page's
          // would be, and Better Auth then wants an origin it trusts.
          origin: new URL(options.serviceUrl).origin,
          "user-agent": thinkiteUserAgent({
            version: options.appVersion,
            platform: "macOS",
            deviceName: await options.computerName(),
          }),
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...(init.token === undefined
            ? {}
            : { authorization: `Bearer ${init.token}` }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
      });
    } catch {
      throw new AccountError("unreachable");
    }
    if (res.status === 429) throw new AccountError("rate_limited");
    if (res.status >= 500) throw new AccountError("unreachable");
    return res;
  };

  /** A `/v1` call as the signed-in user. A refused session ends the
   *  sign-in here too. */
  const callSignedIn = async (
    path: string,
    init: Omit<CallInit, "token"> = {},
  ): Promise<Response> => {
    const current = session;
    if (current === null) throw new AccountError("signed_out");
    const res = await call(path, { ...init, token: current.token });
    if (res.status === 401) {
      // Unless the sign-in changed while the answer was on its way.
      if (session === current) {
        session = null;
        notice = "signed_out_elsewhere";
        save();
        // If this fails, `start()` does it.
        await host.disable().catch(() => undefined);
        await options.sharing.signOut().catch(() => undefined);
      }
      throw new AccountError("signed_out");
    }
    if (!res.ok) {
      const { error } = (await res
        .json()
        .catch(() => ({}))) as Partial<AccountApiError>;
      log(`${init.method ?? "GET"} ${path}: ${res.status} ${error ?? ""}`);
      throw new AccountError(
        error === "too_many_computers" ? error : "unreachable",
      );
    }
    return res;
  };

  // ---- this computer in the account's list

  const removeFromList = async (signal?: AbortSignal) => {
    if (session === null) return;
    const { userId } = session;
    const { publicKey } = await host.status();
    await callSignedIn(`/v1/computers/${publicKey}`, {
      method: "DELETE",
      signal,
    });
    unlist.delete(userId);
    save();
  };

  // ---- the shared API keys

  /** Take part for the account that is signed in. */
  const share = async (signal?: AbortSignal) => {
    if (session === null) return;
    const { userId } = session;
    const { accountID, publicKey, address } = await options.sharing.view();
    if (accountID === userId) return;
    const name = (await options.computerName()).slice(0, 100);
    const kind = await options.computerKind();
    const proof = await host.signRegistration(userId);
    await callSignedIn(`/v1/devices/${publicKey}`, {
      method: "PUT",
      body: { address, name, kind, ...proof },
      signal,
    });
    if (signal?.aborted) return;
    await options.sharing.signIn(userId, name, kind);
  };

  /** Bring this computer in line with the account's list (see the top). */
  const reconcile = async (signal?: AbortSignal) => {
    if (session === null) return;
    const { userId } = session;
    if (unlist.has(userId)) {
      await removeFromList(signal);
      return;
    }
    const res = await callSignedIn("/v1/computers", { signal });
    const { computers } = (await res.json()) as ComputerList;
    // Aborted after the answer arrived: the user's step decides now.
    if (signal?.aborted) return;
    const { publicKey, ownerID, listening } = await host.status();
    if (computers.some((c) => c.publicKey === publicKey)) {
      if (!listening) await host.enable(userId);
    } else if (ownerID !== null) {
      notice = "removed_elsewhere";
      await host.disable();
    }
  };

  const sync = () =>
    serialize(async () => {
      const abort = new AbortController();
      backgroundCheck = abort;
      try {
        await reconcile(abort.signal);
        await share(abort.signal);
      } catch (err) {
        if (!abort.signal.aborted) log(`check failed: ${err}`);
      } finally {
        backgroundCheck = null;
      }
    });

  const endSession = async () => {
    const ended = session;
    // Locally first: nobody gets in from here on, whatever the network does.
    await host.disable();
    // The keys of the account are gone from here, and those of this computer
    // count again.
    await options.sharing.signOut().catch((err) => log(`shared keys: ${err}`));
    if (ended === null) return;
    if (unlist.has(ended.userId)) {
      await removeFromList().catch(() => undefined);
    }
    session = null;
    save();
    await call("/api/auth/sign-out", {
      method: "POST",
      body: {},
      token: ended.token,
    }).catch(() => undefined);
  };

  let markLoaded = () => {};
  const loaded = new Promise<void>((resolve) => {
    markLoaded = resolve;
  });

  return {
    /** Settled once the stored sign-in has been read: `status()` means
     *  nothing before that. */
    loaded,

    /** Read the stored sign-in and start checking the account's list. */
    async start(): Promise<void> {
      await serialize(async () => {
        await load();
        markLoaded();
        // Remote control goes on with the server; it may only stay on for
        // the account that is signed in.
        try {
          const { ownerID } = await host.status();
          if (ownerID !== null && ownerID !== session?.userId)
            await host.disable();
          const { accountID } = await options.sharing.view();
          if (accountID !== null && accountID !== session?.userId)
            await options.sharing.signOut();
        } catch (err) {
          log(`remote control: ${err}`);
        }
      });
      timer = setInterval(() => void sync(), SYNC_INTERVAL_MS);
      timer.unref();
      await sync();
    },

    stop(): void {
      if (timer !== null) clearInterval(timer);
      backgroundCheck?.abort();
    },

    /** Check the account's list now rather than at the next interval. */
    sync,

    /** Look now whether a device wants to be let in, and for new keys. */
    async check(): Promise<void> {
      if (session === null) return;
      const seen = await options.sharing.sync().catch(() => null);
      // Not taking part: perhaps this computer was removed elsewhere.
      if (seen?.state === "signedOut") await sync();
    },

    async status(): Promise<AccountStatus> {
      const [remote, shared] = await Promise.all([
        host.status().catch(() => null),
        session && options.sharing.view().catch(() => null),
      ]);
      return {
        user:
          session && shared?.state !== "waiting"
            ? { email: session.email }
            : null,
        remoteControl: {
          available: remote !== null,
          enabled: remote !== null && remote.ownerID !== null,
          listening: remote !== null && remote.listening,
        },
        sharing:
          !session || !shared || shared.state === "signedOut"
            ? null
            : {
                state: shared.state,
                email: session.email,
                code: shared.code,
                waiting: shared.waiting,
              },
        notice,
      };
    },

    /** Email a sign-in code. */
    async sendCode(email: string): Promise<void> {
      const res = await call("/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        body: { email, type: "sign-in" },
      });
      if (!res.ok) throw await signInError(res, log);
    },

    signIn: (email: string, code: string) =>
      userStep(async () => {
        const res = await call("/api/auth/sign-in/email-otp", {
          method: "POST",
          body: { email, otp: code },
        });
        if (!res.ok) throw await signInError(res, log);
        const token = res.headers.get("set-auth-token");
        const { user } = (await res.json()) as {
          user?: { id: string; email: string };
        };
        if (!token || !user) throw new AccountError("unreachable");
        const sealedToken = await vault.seal(token);
        await endSession(); // whoever was signed in before
        session = {
          token,
          sealedToken,
          userId: user.id,
          email: user.email,
        };
        notice = null;
        save();
        // Remote control comes back if this computer is still listed; the
        // next check tries again if this one fails.
        await reconcile().catch((err) => log(`check failed: ${err}`));
        await share().catch((err) => log(`shared keys: ${err}`));
      }),

    signOut: () =>
      userStep(async () => {
        notice = null;
        await endSession();
      }),

    setRemoteControl: (on: boolean) =>
      userStep(async () => {
        const { publicKey } = await host.status();
        if (session === null) throw new AccountError("signed_out");
        const { userId } = session;
        notice = null;
        // Until the service confirms, assume the list may hold this
        // computer: an answer lost on the way must not leave it listed
        // with the switch off.
        if (!on) await host.disable();
        unlist.add(userId);
        save();
        if (!on) {
          // Off is off already; the next check finishes the removal.
          await removeFromList().catch((err) => log(`not unlisted: ${err}`));
          return;
        }
        await callSignedIn(`/v1/computers/${publicKey}`, {
          method: "PUT",
          body: {
            name: (await options.computerName()).slice(0, 100),
            kind: await options.computerKind(),
            ...(await host.signRegistration(userId)),
          } satisfies RegisterComputerRequest,
        });
        unlist.delete(userId);
        save();
        await host.enable(userId);
      }),

    /** Those that want to be let in first, then this computer. */
    async devices(): Promise<AccountDevice[]> {
      const read = async <T>(path: string) =>
        (await (await callSignedIn(path)).json()) as T;
      const [{ devices: signIns }, { computers }, shared] = await Promise.all([
        read<{ devices: Array<Device & { publicKey?: string | null }> }>(
          "/v1/devices",
        ),
        read<ComputerList>("/v1/computers"),
        options.sharing.view().catch(() => null),
      ]);
      const knows = shared?.state === "in";
      const members = shared?.members ?? [];
      const isIn = (publicKey: string | null) =>
        knows ? members.some((one) => one.publicKey === publicKey) : null;
      const list: AccountDevice[] = signIns.map(
        ({ id, publicKey = null, name, platform, createdAt, current }) => ({
          sessionId: id,
          publicKey,
          name,
          platform,
          createdAt,
          current,
          isIn: isIn(publicKey),
        }),
      );
      // Computers without a screen have no sign-in.
      const others = [
        ...computers,
        ...members.map((one) => ({ ...one, createdAt: null })),
        ...(shared?.waiting ?? []).map((one) => ({ ...one, createdAt: null })),
      ];
      for (const { publicKey, name, createdAt } of others) {
        if (list.some((one) => one.publicKey === publicKey)) continue;
        list.push({
          sessionId: null,
          publicKey,
          name,
          platform: null,
          createdAt,
          current: publicKey === shared?.publicKey,
          isIn: isIn(publicKey),
        });
      }
      const asks = (one: AccountDevice) =>
        shared?.waiting.some((asking) => asking.publicKey === one.publicKey);
      const place = (one: AccountDevice) =>
        asks(one) ? 0 : one.current ? 1 : 2;
      return list.sort((a, b) => place(a) - place(b));
    },

    /** Take another device out of the account. */
    async removeDevice(device: {
      sessionId: string | null;
      publicKey: string | null;
    }): Promise<void> {
      const { sessionId, publicKey } = device;
      const shared = await options.sharing.view().catch(() => null);
      // The others need a new key then, which only one that is in can make.
      if (publicKey && shared?.state === "in") {
        await onSharing(options.sharing.remove(publicKey));
        return;
      }
      if (sessionId)
        await callSignedIn(`/v1/devices/${encodeURIComponent(sessionId)}`, {
          method: "DELETE",
        });
      if (publicKey)
        await callSignedIn(`/v1/computers/${encodeURIComponent(publicKey)}`, {
          method: "DELETE",
        });
    },

    /** Let a device in, with the code that it shows. */
    async approve(publicKey: string, code: string): Promise<void> {
      await onSharing(options.sharing.approve(publicKey, code));
    },

    /** Another code for this computer. */
    async newCode(): Promise<void> {
      await onSharing(options.sharing.newCode());
    },

    /** When no device is left that could let this one in. */
    async startOver(): Promise<void> {
      await onSharing(options.sharing.startOver());
    },
  };
}

/** Better Auth's refusal of an address or a code. */
async function signInError(
  res: Response,
  log: (message: string) => void,
): Promise<AccountError> {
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
      log(`sign-in refused: ${res.status} ${code ?? ""}`);
      return new AccountError("unreachable");
  }
}

// ---- /api/account, for the window

const BODY_MAX_BYTES = 4096;

async function readJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The account routes. Each answers with JSON: the new `AccountStatus`
 * after a change, or `{ error: AccountErrorCode }` with status 400. False
 * when the path is not one of them.
 */
export async function handleAccountRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  account: Account,
): Promise<boolean> {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const routes: Record<string, () => Promise<unknown>> = {
    "GET /api/account": async () => {
      await account.loaded;
      return account.status();
    },
    "GET /api/account/devices": () => account.devices(),
    "POST /api/account/code": async () => {
      await account.sendCode(text((await readJson(req)).email));
      return account.status();
    },
    "POST /api/account/sign-in": async () => {
      const body = await readJson(req);
      await account.signIn(text(body.email), text(body.code));
      return account.status();
    },
    "POST /api/account/sign-out": async () => {
      await account.signOut();
      return account.status();
    },
    "POST /api/account/remote-control": async () => {
      await account.setRemoteControl((await readJson(req)).enabled === true);
      return account.status();
    },
    "POST /api/account/check": async () => {
      await account.check();
      return account.status();
    },
    "POST /api/account/devices/remove": async () => {
      const body = await readJson(req);
      await account.removeDevice({
        sessionId: text(body.sessionId) || null,
        publicKey: text(body.publicKey) || null,
      });
      return account.status();
    },
    "POST /api/account/devices/approve": async () => {
      const body = await readJson(req);
      await account.approve(text(body.publicKey), text(body.code));
      return account.status();
    },
    "POST /api/account/sharing/code": async () => {
      await account.newCode();
      return account.status();
    },
    "POST /api/account/sharing/start-over": async () => {
      await account.startOver();
      return account.status();
    },
  };
  const route = routes[`${req.method} ${pathname}`];
  if (route === undefined) return false;
  let status = 200;
  let body: unknown;
  try {
    body = await route();
  } catch (err) {
    if (!(err instanceof AccountError)) throw err;
    status = 400;
    body = { error: err.code };
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
  return true;
}
