import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToBase64Url } from "./base64";

// The devices of an account share one box with the API keys and the list of
// devices. The account service stores it, but cannot open it, so it cannot
// let anybody into the user's computers either. packages/server/CODE.md says
// how that works; this is the phone's side of `src/sharing` there.
//
// The phone has the key of the box, to let in other devices and to take them
// out. It has no use for the API keys, and keeps none.

/** Answers questions with the encryption of the server, which is in Rust
 *  (`packages/server/circle/phone`). */
export type Circle = (question: string) => Promise<string>;

/** The key by which computers know this phone. */
export interface DeviceKey {
  publicKeyB64: string;
  privateKeySeed: Uint8Array;
  sign(bytes: Uint8Array): Promise<string>;
}

export interface Member {
  publicKey: string;
  /** Where it gets letters. */
  address: string;
  name: string;
  kind: string;
}

/** A device that wants to be let in. */
export interface Asking extends Member {
  /** Another one each time it asks. */
  message: string;
}

/** What the phone remembers of an account. It stays when the user signs out,
 *  so that they need no code to come back. */
interface Known {
  key: string | null;
  epoch: number;
  /** The service must not bring back an older one. Zero until it has the box
   *  that this phone made. */
  version: number;
  /** Once there is somebody, nothing that the service says lets in others. */
  members: Member[];
  /** Signed in, and it has the box. */
  isIn: boolean;
}

const NOTHING: Known = {
  key: null,
  epoch: 0,
  version: 0,
  members: [],
  isIn: false,
};

interface Stored {
  epoch: number;
  version: number;
  box: string | null;
  letter: {
    from: string;
    text: string;
    address: string | null;
    vouchedBy: string | null;
    voucher: string | null;
  } | null;
  waiting: Asking[];
}

/** What is in the box. A newer Thinkite may have put in more, which stays. */
interface Secrets {
  members: Member[];
  keys: unknown[];
}

/** How things are, as the service and the box say. */
interface Now {
  known: Known;
  /** Null as long as another device has to let this phone in. */
  secrets: Secrets | null;
  waiting: Asking[];
}

export type SharingProblem = "wrong_code" | "not_asking" | "outdated";

export class SharingError extends Error {
  readonly code: SharingProblem;
  constructor(code: SharingProblem) {
    super(code);
    this.code = code;
  }
}

export interface SharingOptions {
  storage: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
  circle: Circle;
  device: () => Promise<DeviceKey>;
  name: string;
  now: () => number;
  /** A request to the account service; `text` is the body. Resolves with
   *  what it says also after a 404 or 409, and rejects for all else. */
  send(
    path: string,
    init: { method: string; text: string; headers: Record<string, string> },
  ): Promise<Response>;
}

const KEY = "thinkite_circle_v1";
/** How often another device may be faster. */
const ATTEMPTS = 5;
/** How long a code is good for, and for how many answers that do not fit. */
const LIFE_MS = 15 * 60_000;
const TRIES = 3;
/** How often to look for an answer. */
const PAUSE_MS = 2_000;
/** How long the new device may take to tell whether the code was right. */
const PATIENCE_MS = 30_000;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const bytes = (text: string) => new TextEncoder().encode(text);

export type Sharing = ReturnType<typeof createSharing>;

export function createSharing(options: SharingOptions) {
  const { storage, now } = options;
  let loaded: Promise<DeviceKey> | null = null;
  const device = () => {
    loaded ??= options.device().catch((err: unknown) => {
      loaded = null;
      throw err;
    });
    return loaded;
  };

  const circle = async <T>(
    what: string,
    question: Record<string, unknown> = {},
  ): Promise<T> => {
    const text = await options.circle(
      JSON.stringify({ do: what, ...question }),
    );
    const { ok, error } = JSON.parse(text) as { ok?: T; error?: string };
    if (error !== undefined) throw new Error(`circle ${what}: ${error}`);
    return ok as T;
  };
  /** For questions that need this phone's own key. */
  const own = async <T>(what: string, question: Record<string, unknown> = {}) =>
    circle<T>(what, {
      device: bytesToBase64Url((await device()).privateKeySeed),
      ...question,
    });

  // ---- what the phone remembers

  const readAll = async () =>
    JSON.parse((await storage.get(KEY)) ?? "{}") as Record<string, Known>;
  const read = async (account: string) =>
    (await readAll())[account] ?? { ...NOTHING };
  const keep = async (account: string, known: Known | null) => {
    const { [account]: _, ...others } = await readAll();
    await storage.set(
      KEY,
      JSON.stringify(known ? { ...others, [account]: known } : others),
    );
  };

  /** One conversation with the service at a time. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = turn.then(work);
    turn = result.catch(() => undefined);
    return result;
  };

  // ---- the service

  /** Signed with the phone's key. `pass` shows that it has that of the box. */
  const ask = async (
    method: string,
    path: string,
    { body, pass }: { body?: unknown; pass?: string } = {},
  ): Promise<Response> => {
    const { publicKeyB64, sign } = await device();
    const text = body === undefined ? "" : JSON.stringify(body);
    const issuedAt = Math.floor(now() / 1000);
    const hash = bytesToBase64Url(sha256(bytes(text)));
    const signature = await sign(
      bytes(
        [
          "thinkite-request-v1",
          method,
          path,
          hash,
          publicKeyB64,
          issuedAt,
        ].join("\n"),
      ),
    );
    return options.send(path, {
      method,
      text,
      headers: {
        authorization: `Thinkite ${publicKeyB64}.${issuedAt}.${signature}`,
        ...(pass && { "x-thinkite-pass": pass }),
      },
    });
  };

  const passOf = async (account: string, { key, epoch }: Known) =>
    key === null ? undefined : circle<string>("pass", { key, account, epoch });

  const myself = async (): Promise<Member> => ({
    publicKey: (await device()).publicKeyB64,
    address: await own<string>("address"),
    name: options.name,
    kind: "phone",
  });

  // ---- the box

  /** Stores a box at the service and here. False if another device was
   *  faster. */
  const put = async (
    account: string,
    next: { key: string; epoch: number; version: number; secrets: Secrets },
    right: { pass?: string; code?: string },
    change: { letters?: Record<string, string>; removed?: string[] } = {},
  ): Promise<boolean> => {
    const { key, epoch, version, secrets } = next;
    const sealed = await circle<{ box: string; passHash: string }>("seal", {
      key,
      account,
      epoch,
      version,
      secrets: JSON.stringify(secrets),
    });
    const { pass, code } = right;
    const res = await ask("PUT", "/v1/circle/box", {
      pass,
      body: { epoch, version, ...sealed, ...change, code },
    });
    if (!res.ok) return false;
    const { members } = secrets;
    await keep(account, { key, epoch, version, members, isIn: true });
    return true;
  };

  /** The key of a new epoch, if a device wrote it to us that we know, or
   *  that one we know let in. */
  const newKey = async (
    account: string,
    known: Known,
    { epoch, letter }: Stored,
  ): Promise<string | null> => {
    if (letter === null) return null;
    const { from, text, vouchedBy, voucher } = letter;
    const isKnown = (key: string) =>
      known.members.find((member) => member.publicKey === key);
    let address = isKnown(from)?.address;
    if (
      address === undefined &&
      letter.address !== null &&
      voucher !== null &&
      vouchedBy !== null &&
      isKnown(vouchedBy) &&
      (await circle<boolean>("isVouched", {
        voucher,
        by: vouchedBy,
        account,
        since: known.epoch,
        publicKey: from,
        address: letter.address,
      }))
    )
      address = letter.address;
    if (address === undefined) return null;
    return own<string | null>("read", {
      address,
      account,
      epoch,
      letter: text,
    });
  };

  /** Null if there is more to do. */
  const step = async (account: string): Promise<Now | null> => {
    const known = await read(account);
    const res = await ask("GET", "/v1/circle/box?version=0", {
      pass: await passOf(account, known),
    });
    const stored = (await res.json()) as Stored;
    const { epoch, version, waiting } = stored;
    if (version === 0 && known.version === 0) {
      // The first device of an account makes the box. It keeps the key first,
      // in case it does not hear that the box arrived.
      const key = known.key ?? (await circle<string>("key"));
      await keep(account, { ...NOTHING, key, epoch: 1 });
      const secrets = { members: [await myself()], keys: [] };
      await put(account, { key, epoch: 1, version: 1, secrets }, {});
      return null;
    }
    /** Like a new device, the phone needs a code then. */
    const lackKey = async (): Promise<Now> => {
      await keep(account, NOTHING);
      return { known: NOTHING, secrets: null, waiting: [] };
    };
    if (known.key === null) return lackKey();
    if (epoch < known.epoch || version < known.version || stored.box === null)
      throw new Error("the account service has an older box than before");
    const isNewKey = epoch > known.epoch;
    const key = isNewKey ? await newKey(account, known, stored) : known.key;
    if (key === null) return lackKey();
    const text = await circle<string | null>("open", {
      key,
      account,
      epoch,
      version,
      sealed: stored.box,
    });
    if (text === null) {
      if (isNewKey || !known.isIn) return lackKey();
      throw new Error("the box does not open with the key of the account");
    }
    const secrets = JSON.parse(text) as Secrets;
    const { members } = secrets;
    const next = { key, epoch, version, members, isIn: true };
    await keep(account, next);
    const me = await myself();
    if (!members.some((member) => member.publicKey === me.publicKey)) {
      // Whoever has the key was let in.
      await putNext(account, next, {
        ...secrets,
        members: [...members, me],
      });
      return null;
    }
    // With the new key the service also tells who waits.
    return isNewKey ? null : { known: next, secrets, waiting };
  };

  const putNext = async (account: string, known: Known, secrets: Secrets) =>
    put(
      account,
      {
        key: known.key as string,
        epoch: known.epoch,
        version: known.version + 1,
        secrets,
      },
      { pass: await passOf(account, known) },
    );

  const catchUp = async (account: string): Promise<Now> => {
    for (let i = 0; i < ATTEMPTS; i++) {
      const found = await step(account);
      if (found) return found;
    }
    throw new SharingError("outdated");
  };

  /** Changes the box, again if another device was faster. */
  const change = (
    account: string,
    work: (now: Now & { secrets: Secrets }) => Promise<boolean>,
  ) =>
    inTurn(async () => {
      for (let i = 0; i < ATTEMPTS; i++) {
        const { secrets, ...rest } = await catchUp(account);
        if (secrets === null) throw new Error("this phone was not let in");
        if (await work({ ...rest, secrets })) return;
      }
      throw new SharingError("outdated");
    });

  const sync = (account: string) => inTurn(() => catchUp(account));

  const without = (secrets: Secrets, publicKey: string): Secrets => ({
    ...secrets,
    members: secrets.members.filter((one) => one.publicKey !== publicKey),
  });

  return {
    /** Whether the phone has the key, was not let in yet, or (undefined)
     *  never asked, since it signed in with an older app. */
    async isIn(account: string): Promise<boolean | undefined> {
      return (await readAll())[account]?.isIn;
    },

    /** The devices that were let in, as last read. */
    async members(account: string): Promise<Member[]> {
      return (await read(account)).members;
    },

    /** What the service needs to take this phone into an account. */
    async introduction(
      message: (proof: { publicKey: string; issuedAt: number }) => string,
    ) {
      const { publicKeyB64: publicKey, sign } = await device();
      const issuedAt = Math.floor(now() / 1000);
      const { name, kind, address } = await myself();
      const signature = await sign(bytes(message({ publicKey, issuedAt })));
      return { publicKey, name, kind, address, issuedAt, signature };
    },

    /** The user signed in. From now on this phone is one that has to be let
     *  in, unless it has the key already. */
    begin: (account: string) =>
      inTurn(async () =>
        keep(account, { ...(await read(account)), isIn: false }),
      ),

    /** The user signed out; or they deleted the account. Not in turn: what is
     *  under way finds out from this. */
    end: async (account: string, isDeleted: boolean) =>
      keep(
        account,
        isDeleted ? null : { ...(await read(account)), isIn: false },
      ),

    /** Takes over what others changed. */
    async sync(account: string): Promise<{ isIn: boolean; waiting: Asking[] }> {
      const { secrets, waiting } = await sync(account);
      return { isIn: secrets !== null, waiting };
    },

    /**
     * Shows a code and waits until the user typed it on a device that is in.
     * False once the code is void: its time is up, or it was wrong too often.
     */
    async join(
      account: string,
      show: (code: string) => void,
      /** Whether nothing else took its place. */
      isOpen: () => boolean,
    ): Promise<boolean> {
      const { publicKeyB64: publicKey } = await device();
      const { name, kind, address } = await myself();
      const until = now() + LIFE_MS;
      /** With the same code each time. */
      const send = async (code?: string): Promise<string> => {
        const asked = await own<{ code: string; message: string }>("ask", {
          publicKey,
          code,
        });
        const { message } = asked;
        await ask("POST", "/v1/circle/ask", {
          body: { address, name, kind, message },
        });
        return asked.code;
      };
      const hear = async (): Promise<string | null> => {
        while (isOpen() && now() < until) {
          await sleep(PAUSE_MS);
          // Without the network it goes on once that is back.
          const res = await ask("GET", "/v1/circle/ask").catch(
            (err: unknown) => {
              if ((err as { code?: string }).code === "unreachable")
                return null;
              throw err;
            },
          );
          if (res === null) continue;
          if (!res.ok) return null;
          const { answer } = (await res.json()) as { answer: string | null };
          if (answer !== null) return answer;
        }
        return null;
      };
      let code: string | undefined;
      for (let i = 0; i < TRIES && isOpen(); i++) {
        code = await send(code);
        if (isOpen()) show(code);
        const answer = await hear();
        if (answer === null || !isOpen()) return false;
        // Each answer uses up a try, whoever it was from.
        const gift = await circle<{
          account: string;
          key: string;
          epoch: number;
          version: number;
        } | null>("receive", { answer }).catch(() => null);
        if (gift?.account !== account) continue;
        const { key, epoch, version } = gift;
        const isIn = await inTurn(async () => {
          await keep(account, { ...NOTHING, key, epoch, version });
          return (await catchUp(account)).secrets !== null;
        });
        // Not if the others changed the key just now.
        if (isIn) return true;
      }
      return false;
    },

    /** Hands the key to the device that shows this code. */
    async approve(
      account: string,
      publicKey: string,
      code: string,
    ): Promise<void> {
      const find = ({ waiting }: Now) =>
        waiting.find((one) => one.publicKey === publicKey);
      let now_ = await sync(account);
      let asking = find(now_);
      if (!asking) throw new SharingError("not_asking");
      const has = ({ known }: Now) =>
        known.members.some((member) => member.publicKey === publicKey);
      if (has(now_)) {
        // It was in, but lost the key. That it is back in the box is how we
        // see that the code was right.
        await change(account, ({ known, secrets }) =>
          putNext(account, known, without(secrets, publicKey)),
        );
        now_ = await sync(account);
        asking = find(now_);
        if (!asking) throw new SharingError("not_asking");
      }
      const { key, epoch, version } = now_.known;
      const { address, message } = asking;
      const reply = await own<{ answer: string; voucher: string }>("answer", {
        code,
        publicKey,
        address,
        message,
        account,
        key,
        epoch,
        version,
      });
      const res = await ask("POST", "/v1/circle/answer", {
        pass: await passOf(account, now_.known),
        body: { publicKey, message, ...reply },
      });
      if (!res.ok) throw new SharingError("not_asking");
      for (const until = now() + PATIENCE_MS; now() < until;) {
        await sleep(PAUSE_MS);
        now_ = await sync(account);
        if (has(now_)) return;
        // It asks again, so what we answered did not fit.
        const again = find(now_);
        if (again && again.message !== message) break;
      }
      throw new SharingError("wrong_code");
    },

    /** Takes a device out. The others get a new key, so that it cannot read
     *  what comes next. */
    remove: (account: string, publicKey: string) =>
      change(account, async ({ known, secrets }) => {
        const pass = await passOf(account, known);
        const rest = without(secrets, publicKey);
        if (rest.members.length === secrets.members.length) {
          await ask("DELETE", `/v1/devices/${publicKey}`, { pass });
          return true;
        }
        const key = await circle<string>("key");
        const epoch = known.epoch + 1;
        const letters: Record<string, string> = {};
        // Also to ourselves: the app may end right after.
        for (const member of rest.members)
          letters[member.publicKey] = await own<string>("write", {
            to: member.address,
            account,
            epoch,
            key,
          });
        return put(
          account,
          { key, epoch, version: known.version + 1, secrets: rest },
          { pass },
          { letters, removed: [publicKey] },
        );
      }),

    /** Sends the user the code for `startOver`. */
    async mailStartOver(): Promise<void> {
      await ask("POST", "/v1/circle/start-over", { body: {} });
    },

    /** Makes a new box, because no device is left that could open the old
     *  one. All other devices are signed out. */
    startOver: (account: string, code: string) =>
      inTurn(async () => {
        const secrets = { members: [await myself()], keys: [] };
        for (let i = 0; i < ATTEMPTS; i++) {
          const res = await ask("GET", "/v1/circle/box?version=0");
          const { epoch, version } = (await res.json()) as Stored;
          const key = await circle<string>("key");
          const next = { key, epoch: epoch + 1, version: version + 1, secrets };
          if (await put(account, next, { code })) return;
        }
        throw new SharingError("outdated");
      }),
  };
}
