import { randomBytes } from "node:crypto";

/**
 * `/add?code=…`: where `thinkite login` sends people. They sign in, see
 * which computer waits with the code, and allow it or not (pairing.ts).
 *
 * The page keeps its session in memory only: it sends no cookies and takes
 * none (`credentials: "omit"`), so no other site can use it, and it signs
 * out when it is done. More ways to sign in belong here, next to the email
 * address; the computer that waits does not notice.
 */
export function addPage(): Response {
  const nonce = randomBytes(16).toString("base64");
  return new Response(html(nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

const html = (nonce: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Add a computer · Thinkite</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --bg: #fcfdfe; --ink: #141821; --muted: #566071; --line: rgba(20, 24, 33, .16); --bad: #b3261e; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0c1118; --ink: #f3f5fb; --muted: #a3adbf; --line: rgba(255, 255, 255, .2); --bad: #ffb4ab; } }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--ink); font: 16px/1.5 ui-sans-serif, system-ui, sans-serif; }
  main { width: 100%; max-width: 380px; }
  h1 { font-size: 24px; line-height: 1.25; margin: 0 0 8px; overflow-wrap: anywhere; }
  p { margin: 0 0 20px; color: var(--muted); }
  label { display: block; font-size: 14px; font-weight: 600; margin-bottom: 6px; }
  input { width: 100%; font: inherit; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: inherit; margin-bottom: 14px; }
  button { width: 100%; font: inherit; font-weight: 600; padding: 11px; border-radius: 10px; border: 1px solid var(--ink); background: var(--ink); color: var(--bg); cursor: pointer; margin-bottom: 10px; }
  button.quiet { background: transparent; color: inherit; border-color: var(--line); }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid #3b82f6; outline-offset: 2px; }
  .code { font: 600 26px/1.2 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: .06em; padding: 14px; text-align: center; border: 1px solid var(--line); border-radius: 12px; margin-bottom: 20px; }
  #error { color: var(--bad); margin: 6px 0 0; min-height: 1.5em; }
</style>
</head>
<body>
<main>
  <form id="ask-code">
    <h1>Add a computer</h1>
    <p>Run <b>thinkite login</b> on that computer. It shows a code.</p>
    <label for="code">Code</label>
    <input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required>
    <button>Continue</button>
  </form>
  <form id="ask-email" hidden>
    <h1>Sign in to Thinkite</h1>
    <p>Use the email address you use on your phone. A new address makes a new account.</p>
    <label for="email">Email</label>
    <input id="email" type="email" autocomplete="email" required>
    <button>Send me a code</button>
  </form>
  <form id="ask-otp" hidden>
    <h1>Check your email</h1>
    <p>We sent a six-digit code to <b id="sent-to"></b>.</p>
    <label for="otp">Code from the email</label>
    <input id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
    <button>Sign in</button>
    <button type="button" class="quiet" id="other-email">Use another address</button>
  </form>
  <form id="confirm" hidden>
    <h1>Add <span id="name"></span>?</h1>
    <p>Only if you just ran <b>thinkite login</b> yourself, and it shows this code:</p>
    <div class="code" id="shown"></div>
    <p>You can then use Thinkite on that computer from your other devices.</p>
    <button>Add this computer</button>
    <button type="button" class="quiet" id="refuse">Don't add it</button>
  </form>
  <section id="done" hidden>
    <h1 id="done-title"></h1>
    <p id="done-text"></p>
  </section>
  <p id="error" role="alert"></p>
</main>
<script type="module" nonce="${nonce}">
const $ = (id) => document.getElementById(id);
const steps = ["ask-code", "ask-email", "ask-otp", "confirm", "done"];
let code = "", token = null;

function show(step) {
  for (const id of steps) $(id).hidden = id !== step;
  $("error").textContent = "";
  $(step).querySelector("input")?.focus();
}
function finish(title, text) {
  $("done-title").textContent = title;
  $("done-text").textContent = text;
  show("done");
}

const SAYS = {
  INVALID_OTP: "That code isn't right. Check it and try again.",
  OTP_EXPIRED: "That code has expired. Send a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Send a new one.",
  INVALID_EMAIL: "That doesn't look like an email address.",
  VALIDATION_ERROR: "That doesn't look like an email address.",
  unauthenticated: "You were signed out. Load this page again.",
  unknown_pairing: "No computer waits with this code. It may be too old: run thinkite login again.",
};
async function ask(path, body, method = "POST") {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: "omit",
      headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      ...(method === "POST" && { body: JSON.stringify(body ?? {}) }),
    });
  } catch {
    throw new Error("Couldn't reach Thinkite. Check your connection and try again.");
  }
  if (res.ok) return res;
  if (res.status === 429) throw new Error("Too many tries. Wait a minute, then try again.");
  const { code, error } = await res.json().catch(() => ({}));
  throw new Error(SAYS[code ?? error] ?? "Something went wrong. Try again.");
}
/** One thing at a time, and what went wrong below it. */
function on(id, event, work) {
  $(id).addEventListener(event, async (e) => {
    e.preventDefault();
    const buttons = document.querySelectorAll("button");
    $("error").textContent = "";
    for (const one of buttons) one.disabled = true;
    try { await work(); } catch (err) { $("error").textContent = err.message; }
    for (const one of buttons) one.disabled = false;
  });
}
const pairing = (rest = "") => "/v1/pairings/" + encodeURIComponent(code) + rest;

on("ask-code", "submit", async () => {
  code = $("code").value.toUpperCase().replace(/[^A-Z]/g, "");
  if (code.length !== 8) throw new Error("The code has eight letters.");
  if (token === null) return show("ask-email");
  await confirm();
});
on("ask-email", "submit", async () => {
  const email = $("email").value.trim();
  await ask("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  $("sent-to").textContent = email;
  $("otp").value = "";
  show("ask-otp");
});
on("other-email", "click", async () => show("ask-email"));
on("ask-otp", "submit", async () => {
  const res = await ask("/api/auth/sign-in/email-otp", { email: $("email").value.trim(), otp: $("otp").value });
  token = res.headers.get("set-auth-token");
  if (!token) throw new Error("Something went wrong. Try again.");
  await confirm();
});
async function confirm() {
  let computer;
  try {
    computer = await (await ask(pairing(), undefined, "GET")).json();
  } catch (err) {
    // With another code it can still work.
    show("ask-code");
    throw err;
  }
  $("name").textContent = computer.name;
  $("shown").textContent = code.slice(0, 4) + "-" + code.slice(4);
  show("confirm");
}
async function leave() {
  await ask("/api/auth/sign-out").catch(() => {});
  token = null;
}
on("confirm", "submit", async () => {
  await ask(pairing("/allow"));
  await leave();
  finish("Done", "Go back to the terminal. In a moment the computer is in Thinkite on your phone.");
});
on("refuse", "click", async () => {
  await ask(pairing("/refuse"));
  await leave();
  finish("Not added", "If you didn't run thinkite login yourself, somebody tried to get a computer of theirs into your account.");
});

const given = (new URLSearchParams(location.search).get("code") ?? "").toUpperCase().replace(/[^A-Z]/g, "");
if (given.length === 8) { code = given; $("code").value = given.slice(0, 4) + "-" + given.slice(4); show("ask-email"); } else show("ask-code");
</script>
</body>
</html>
`;
