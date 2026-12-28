/**
 * What the page asks of the account service (packages/account).
 *
 * The session stays in memory: the page sends no cookies and takes none
 * (`credentials: "omit"`), so no other site can use it, and it signs out
 * when it is done.
 */
const SERVICE = import.meta.env.DEV
  ? "http://localhost:8787"
  : "https://account.thinkite.dev";

let token: string | null = null;

const MESSAGES: Record<string, string> = {
  INVALID_OTP: "That code isn't right. Check it and try again.",
  OTP_EXPIRED: "That code has expired. Send a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Send a new one.",
  INVALID_EMAIL: "That doesn't look like an email address.",
  VALIDATION_ERROR: "That doesn't look like an email address.",
  unauthenticated: "You were signed out. Load this page again.",
  TOO_MANY_MAILS: "Too many codes. Try again in an hour.",
  unknown_pairing:
    "This page is too old. Remove the computer in Thinkite, under Settings, Account.",
  too_late:
    "This computer is in your account already. Remove it in Thinkite, under Settings, Account.",
};

class Failure extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function ask(
  method: "GET" | "POST",
  path: string,
  body: object = {},
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(SERVICE + path, {
      method,
      credentials: "omit",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error(
      "Couldn't reach Thinkite. Check your connection and try again.",
    );
  }
  if (res.ok) return res;
  const { code, error } = (await res.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
  };
  throw new Failure(
    MESSAGES[code ?? error ?? ""] ??
      (res.status === 429
        ? "Too many tries. Wait a minute, then try again."
        : "Something went wrong. Try again."),
    res.status,
  );
}

export const sendCode = (email: string) =>
  ask("POST", "/api/auth/email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });

export async function signIn(email: string, otp: string) {
  const res = await ask("POST", "/api/auth/sign-in/email-otp", { email, otp });
  token = res.headers.get("set-auth-token");
}

async function signOut() {
  // It is forgotten here in any case.
  await ask("POST", "/api/auth/sign-out").catch(() => {});
  token = null;
}

const pairing = (code: string) => `/v1/pairings/${code}`;

/** Null if none waits with this code any more. */
export async function waitingComputer(code: string) {
  const res = await ask("GET", pairing(code)).catch((err: unknown) => {
    if (err instanceof Failure && err.status === 404) return null;
    throw err;
  });
  if (!res) return null;
  return (await res.json()) as { name: string; needsCode: boolean };
}

/** Whether another device has to be told a code now. */
export async function allow(code: string) {
  const res = await ask("POST", `${pairing(code)}/allow`);
  await signOut();
  return ((await res.json()) as { needsCode: boolean }).needsCode;
}

/** Also takes it back if it was allowed. */
export async function refuse(code: string) {
  await ask("POST", `${pairing(code)}/refuse`);
  if (token) await signOut();
}
