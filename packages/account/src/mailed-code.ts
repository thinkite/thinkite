import { createHash, randomInt } from "node:crypto";
import type { Pool } from "pg";
import type { ReviewAccount } from "./auth.ts";
import type { OtpMailer, OtpPurpose } from "./email.ts";

/**
 * Codes by email. Deleting the account takes one of its own: being signed in is
 * not enough, nor is a code to sign in with.
 */
export const DELETE_CODE_TTL_SECONDS = 10 * 60;

/** Six digits are few, so there must not be many tries: three for each code,
 *  and so many codes for an address. */
const TRIES = 3;
export const CODES_PER_HOUR = 5;

const hash = (code: string) =>
  createHash("sha256").update(code).digest("base64url");

/** Counts a code that is about to be sent. False if there were too many. */
export async function mayMail(
  pool: Pool,
  email: string,
  purpose: OtpPurpose,
  now: Date,
): Promise<boolean> {
  await pool.query("delete from sent_mail where sent_at <= $1", [
    new Date(now.getTime() - 60 * 60 * 1000),
  ]);
  const { rowCount } = await pool.query(
    `insert into sent_mail (email, purpose, sent_at) select $1, $2, $3
     where (select count(*) from sent_mail where email = $1 and purpose = $2) < $4`,
    [email.trim().toLowerCase(), purpose, now, CODES_PER_HOUR],
  );
  return rowCount === 1;
}

/** Only the last code counts. False if there were too many already. */
export async function mailDeleteCode(
  pool: Pool,
  userId: string,
  mail: { mailer: OtpMailer; reviewAccount?: ReviewAccount | null },
  now: Date,
): Promise<boolean> {
  const { rows } = await pool.query<{ email: string }>(
    `select email from "user" where id = $1`,
    [userId],
  );
  const email = rows[0]!.email;
  if (!(await mayMail(pool, email, "delete-account", now))) return false;
  const isReview = email === mail.reviewAccount?.email;
  const code = isReview
    ? mail.reviewAccount!.code
    : String(randomInt(1_000_000)).padStart(6, "0");
  await pool.query(
    `insert into delete_code (user_id, code_hash, sent_at) values ($1, $2, $3)
     on conflict (user_id) do update
       set code_hash = excluded.code_hash, sent_at = excluded.sent_at, tries = 0`,
    [userId, hash(code), now],
  );
  if (!isReview) await mail.mailer.send(email, code, "delete-account");
  return true;
}

export type CodeProblem = "wrong_code" | "code_expired" | "too_many_attempts";

/** Null if it is this one. That does not use it up. */
export async function checkDeleteCode(
  pool: Pool,
  userId: string,
  code: string,
  now: Date,
): Promise<CodeProblem | null> {
  const { rows } = await pool.query<{
    is_right: boolean;
    sent_at: Date;
    tries: number;
  }>(
    `update delete_code set tries = tries + (code_hash <> $2)::int
     where user_id = $1
     returning code_hash = $2 as is_right, sent_at, tries`,
    [userId, hash(code)],
  );
  const last = rows[0];
  if (
    !last ||
    now.getTime() - last.sent_at.getTime() > DELETE_CODE_TTL_SECONDS * 1000
  )
    return "code_expired";
  if (last.tries >= TRIES + (last.is_right ? 0 : 1)) return "too_many_attempts";
  return last.is_right ? null : "wrong_code";
}
