import { sign } from "node:crypto";
import type { Pool } from "pg";

/** Thinkite as Apple knows it. */
export interface AppleClient {
  /** The Services ID. */
  clientId: string;
  team: string;
  keyId: string;
  /** The .p8 file of the key. */
  signingKey: string;
}

/** Apple takes one for up to six months. Each start of the service makes a
 *  new one. */
const SECRET_TTL_SECONDS = 150 * 24 * 60 * 60;

/** Apple has no lasting client secret: it is a token signed with our key. */
export function appleSecret({
  clientId,
  team,
  keyId,
  signingKey,
}: AppleClient) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: team,
    iat,
    exp: iat + SECRET_TTL_SECONDS,
    aud: "https://appleid.apple.com",
    sub: clientId,
  };
  const text = `${encode({ alg: "ES256", kid: keyId })}.${encode(claims)}`;
  const signature = sign("sha256", Buffer.from(text), {
    key: signingKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${text}.${signature.toString("base64url")}`;
}

/** What Apple has to be told once the account is deleted. Read it before. */
export async function appleTokens(pool: Pool, userId: string) {
  const { rows } = await pool.query<{ refreshToken: string }>(
    `select "refreshToken" from account
     where "userId" = $1 and "providerId" = 'apple' and "refreshToken" is not null`,
    [userId],
  );
  return rows.map((row) => row.refreshToken);
}

/** Takes Thinkite off the list of apps that the user signs in to with Apple,
 *  as Apple wants it when an account is deleted. */
export async function revokeAtApple(client: AppleClient, token: string) {
  const res = await fetch("https://appleid.apple.com/auth/revoke", {
    method: "POST",
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: appleSecret(client),
      token,
      token_type_hint: "refresh_token",
    }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`Apple says ${res.status}`);
}
