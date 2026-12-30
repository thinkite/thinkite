import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  getSessionFromCtx,
} from "better-auth/api";
import { deleteSessionCookie, setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import * as v from "valibot";
import type { Auth } from "./auth.ts";

/**
 * "Continue with Google" and "Continue with Apple", for the apps and the page
 * alike. Each opens `SIGN_IN_PATH` in a browser. Google or Apple sends that
 * back to this service, and the service sends it on to where it came from (`back`) with a code, for
 * which the app gets its session.
 *
 * The code is worth something only together with the secret whose hash came
 * along at the start, so nobody who sees the address can use it. The browser
 * itself stays signed in nowhere.
 */
export const SIGN_IN_PATH = "/v1/sign-in/:provider{google|apple}";
const DONE_PATH = "/sign-in/browser/done";
const CODE_TTL_MS = 2 * 60 * 1000;

/** The server of a computer (packages/server), and the phone app. */
const APPS =
  /^(http:\/\/127\.0\.0\.1:\d{1,5}\/callback|thinkite(-dev|-preview)?:\/\/sign-in)$/;

const startOf = (webUrl: string) =>
  v.object({
    back: v.pipe(
      v.string(),
      v.check((url) => url === `${webUrl}/device` || APPS.test(url)),
    ),
    /** The SHA-256 of the secret. */
    challenge: v.pipe(v.string(), v.regex(/^[\w-]{43}$/)),
    /** Comes back as it is. */
    state: v.pipe(v.string(), v.regex(/^[\w-]{1,100}$/)),
  });

const withQuery = (url: string, query: Record<string, string>) =>
  `${url}?${new URLSearchParams(query)}`;

const hash = (text: string) =>
  createHash("sha256").update(text).digest("base64url");

/** Sends the browser to Google or Apple. */
export async function beginSignIn(
  request: Request,
  provider: string,
  auth: Auth,
  webUrl: string,
): Promise<Response> {
  const asked = Object.fromEntries(new URL(request.url).searchParams);
  const start = v.safeParse(startOf(webUrl), asked);
  if (!start.success)
    return new Response("This is not a link to sign in with.", { status: 400 });
  const { back, state } = start.output;
  const done = `${auth.options.baseURL}/api/auth${withQuery(DONE_PATH, start.output)}`;

  // Through the front door, where its limits are.
  const { baseURL } = auth.options;
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.set("origin", baseURL);
  headers.delete("content-length");
  const answer = await auth.handler(
    new Request(`${baseURL}/api/auth/sign-in/social`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider,
        callbackURL: done,
        errorCallbackURL: done,
      }),
    }),
  );
  const { url } = (await answer.json().catch(() => ({}))) as { url?: string };
  const to =
    url ??
    withQuery(back, {
      state,
      error: answer.status === 429 ? "too_many_tries" : "unavailable",
    });
  const sent = new Response(null, { status: 302, headers: { location: to } });
  // The browser that comes back has to be the same one.
  for (const cookie of answer.headers.getSetCookie())
    sent.headers.append("set-cookie", cookie);
  return sent;
}

export const browserSignIn = (webUrl: string) =>
  ({
    id: "browser-sign-in",
    endpoints: {
      /** The browser is back, and signed in for a moment, or
       *  there is an error. */
      browserSignInDone: createAuthEndpoint(
        DONE_PATH,
        {
          method: "GET",
          query: v.object({
            ...startOf(webUrl).entries,
            error: v.optional(v.string()),
          }),
        },
        async (ctx) => {
          const { back, challenge, state, error } = ctx.query;
          const found = error ? null : await getSessionFromCtx(ctx);
          if (!found)
            throw ctx.redirect(
              withQuery(back, { state, error: error ?? "unavailable" }),
            );
          const { internalAdapter } = ctx.context;
          await internalAdapter.deleteSession(found.session.token);
          deleteSessionCookie(ctx);
          const code = generateRandomString(32);
          await internalAdapter.createVerificationValue({
            identifier: `browser-sign-in:${hash(code)}`,
            value: JSON.stringify({ userId: found.user.id, challenge }),
            expiresAt: new Date(Date.now() + CODE_TTL_MS),
          });
          throw ctx.redirect(withQuery(back, { state, code }));
        },
      ),
      /** The session, for the app that has the secret. A code works once. */
      signInWithBrowserCode: createAuthEndpoint(
        "/sign-in/browser",
        {
          method: "POST",
          body: v.object({ code: v.string(), secret: v.string() }),
        },
        async (ctx) => {
          const { internalAdapter } = ctx.context;
          const kept = await internalAdapter.consumeVerificationValue(
            `browser-sign-in:${hash(ctx.body.code)}`,
          );
          const { userId, challenge } = JSON.parse(kept?.value ?? "{}") as {
            userId?: string;
            challenge?: string;
          };
          const user =
            userId && challenge === hash(ctx.body.secret)
              ? await internalAdapter.findUserById(userId)
              : null;
          if (!user)
            throw new APIError("BAD_REQUEST", { code: "INVALID_CODE" });
          const session = await internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ user: { id: user.id, email: user.email } });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
