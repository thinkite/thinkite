// Google, as far as the service asks it. Not used outside tests.

import { randomBytes } from "node:crypto";
import { vi } from "vite-plus/test";
import type { TestService } from "./service.ts";

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Whoever comes back from Google from now on is this person. */
export function stubGoogle(person: { email: string; isVerified?: boolean }) {
  const real = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url !== "https://oauth2.googleapis.com/token")
        return real(input, init);
      const claims = {
        iss: "https://accounts.google.com",
        aud: "google-client",
        sub: `id-of-${person.email.toLowerCase()}`,
        email: person.email,
        email_verified: person.isVerified ?? true,
      };
      return Response.json({
        access_token: "access",
        id_token: `${encode({ alg: "RS256" })}.${encode(claims)}.signature`,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email",
      });
    },
  );
}

/** A browser: follows the service to Google and back, up to where it leaves
 *  both. `answer` is what Google sends it back with. */
export async function browseGoogle(
  service: TestService,
  path: string,
  answer: Record<string, string>,
) {
  const cookies = new Map<string, string>();
  let next = new URL(path, "http://localhost:8787");
  const here = next.host;
  for (;;) {
    const res = await service.app.request(
      `http://localhost:8787${next.pathname}${next.search}`,
      {
        headers: {
          cookie: [...cookies].map((pair) => pair.join("=")).join("; "),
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
    if (next.host === "accounts.google.com") {
      const back = new URL(next.searchParams.get("redirect_uri")!);
      back.search = new URLSearchParams({
        state: next.searchParams.get("state")!,
        ...answer,
      }).toString();
      next = back;
    } else if (next.host !== here && next.host !== "localhost:8787")
      return { res, cookies, end: next };
  }
}
