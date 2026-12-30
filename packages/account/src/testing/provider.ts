// Google and Apple, as far as the service asks them. Not used outside tests.

import { randomBytes } from "node:crypto";
import { vi } from "vite-plus/test";
import type { TestService } from "./service.ts";

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const PROVIDERS = {
  google: {
    token: "https://oauth2.googleapis.com/token",
    issuer: "https://accounts.google.com",
  },
  apple: {
    token: "https://appleid.apple.com/auth/token",
    issuer: "https://appleid.apple.com",
  },
};
export type Provider = keyof typeof PROVIDERS;

/** Whoever comes back from there from now on is this person. The answer has
 *  the tokens that Apple is asked to revoke. */
export function stubProvider(
  provider: Provider,
  person: { email: string; isVerified?: boolean },
) {
  const { token, issuer } = PROVIDERS[provider];
  const revoked: (string | null)[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://appleid.apple.com/auth/revoke") {
        revoked.push((init!.body as URLSearchParams).get("token"));
        return new Response();
      }
      if (url !== token) return real(input, init);
      const claims = {
        iss: issuer,
        aud: `${provider}-client`,
        sub: `id-of-${person.email.toLowerCase()}`,
        email: person.email,
        email_verified: person.isVerified ?? true,
      };
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        id_token: `${encode({ alg: "RS256" })}.${encode(claims)}.signature`,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email",
      });
    },
  );
  return revoked;
}

/** A browser: follows the service to Google or Apple and back, up to where it
 *  leaves them. `answer` is what they send it back with. */
export async function browseProvider(
  service: TestService,
  path: string,
  answer: Record<string, string>,
) {
  const cookies = new Map<string, string>();
  let next = new URL(path, "http://localhost:8787");
  /** What Apple's page posts. No cookies go with it. */
  let form: URLSearchParams | null = null;
  const here = next.host;
  for (;;) {
    const res = await service.app.request(
      `http://localhost:8787${next.pathname}${next.search}`,
      {
        ...(form && { method: "POST", body: form }),
        headers: {
          ...(form
            ? { origin: "https://appleid.apple.com" }
            : {
                cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
              }),
          "x-forwarded-for": `203.0.113.${randomBytes(1)[0]}`,
          "user-agent": "Safari",
        },
      },
    );
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) cookies.set(name!, value);
      else cookies.delete(name!);
    }
    if (res.status !== 302) return { res, cookies, end: next };
    next = new URL(res.headers.get("location")!, next);
    form = null;
    if (/^(accounts\.google|appleid\.apple)\.com$/.test(next.host)) {
      const sent = new URLSearchParams({
        state: next.searchParams.get("state")!,
        ...answer,
      });
      const isPosted = next.searchParams.get("response_mode") === "form_post";
      next = new URL(next.searchParams.get("redirect_uri")!);
      if (isPosted) form = sent;
      else next.search = sent.toString();
    } else if (next.host !== here && next.host !== "localhost:8787")
      return { res, cookies, end: next };
  }
}
