/**
 * What the page asks of the account service (packages/account).
 *
 * The session stays in memory: the page sends no cookies and takes none
 * (`credentials: "omit"`), so no other site can use it, and it signs out
 * when it is done.
 */
import type { Provider } from "@/components/SignInForms";

const SERVICE = import.meta.env.DEV
  ? "http://localhost:8787"
  : "https://account.thinkite.dev";

let token: string | null = null;

const MESSAGES: Record<string, string> = {
  INVALID_OTP: "That code isn't right. Check it and try again.",
  INVALID_CODE: "Couldn't sign in. Try again.",
  OTP_EXPIRED: "That code has expired. Send a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Send a new one.",
  INVALID_EMAIL: "That doesn't look like an email address.",
  VALIDATION_ERROR: "That doesn't look like an email address.",
  unauthenticated: "You were signed out. Load this page again.",
  TOO_MANY_MAILS: "Too many codes. Try again in an hour.",
  unknown_pairing:
    "This link doesn't work any more. Run thinkite login on the computer again.",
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

async function enter(way: "email-otp" | "browser", body: object) {
  const res = await ask("POST", `/api/auth/sign-in/${way}`, body);
  token = res.headers.get("set-auth-token");
}

export const signIn = (email: string, otp: string) =>
  enter("email-otp", { email, otp });

// Signing in with Google or Apple leaves the page, and comes back to it. What
// has to be known then waits in this tab. The secret shows the service that the
// code is for this page.

/** The browser is back from there with a code. */
export interface Back {
  provider: Provider;
  finish: () => Promise<void>;
}

const WAITING = "sign-in";
interface Waiting {
  /** Which computer waits. */
  computer: string;
  provider: Provider;
  secret: string;
  state: string;
}

const encode = (bytes: Uint8Array<ArrayBuffer>) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const newSecret = () => encode(crypto.getRandomValues(new Uint8Array(32)));

export async function goTo(provider: Provider, computer: string) {
  const [secret, state] = [newSecret(), newSecret()];
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  const waiting: Waiting = { computer, provider, secret, state };
  sessionStorage.setItem(WAITING, JSON.stringify(waiting));
  const query = new URLSearchParams({
    back: location.origin + location.pathname,
    challenge: encode(new Uint8Array(hash)),
    state,
  });
  location.assign(`${SERVICE}/v1/sign-in/${provider}?${query}`);
}

/** Which computer waits, and how to go on if the browser is back. */
export function readAddress(): {
  computer: string;
  back?: Back;
} {
  const query = new URLSearchParams(location.search);
  const kept = sessionStorage.getItem(WAITING);
  sessionStorage.removeItem(WAITING);
  const waiting = kept === null ? null : (JSON.parse(kept) as Waiting);
  if (waiting === null || query.get("state") !== waiting.state)
    return { computer: query.has("state") ? "" : (query.get("code") ?? "") };
  const { computer, provider, secret } = waiting;
  // As it was before, for loading the page again.
  history.replaceState(null, "", `?${new URLSearchParams({ code: computer })}`);
  const code = query.get("code");
  if (code === null) return { computer };
  return {
    computer,
    back: { provider, finish: () => enter("browser", { code, secret }) },
  };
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
  return (await res.json()) as { name: string };
}

export async function allow(code: string) {
  await ask("POST", `${pairing(code)}/allow`);
  await signOut();
}

export async function refuse(code: string) {
  await ask("POST", `${pairing(code)}/refuse`);
  await signOut();
}
