import { createHash, randomInt } from "node:crypto";
import type { Pool } from "pg";
import type { ReviewAccount } from "./auth.ts";
import type { OtpMailer, OtpPurpose } from "./email.ts";

/**
 * For what being signed in is not enough: a computer gets into an account
 * with a click on a page. A device that has lost all others can make a new
 * box (circle.ts), which signs the others out and gives up the keys in the
 * old one, and the account can be deleted. Both need a code from the user's
 * email, however they sign in. It is good for nothing else.
 */
export const MAILED_CODE_TTL_SECONDS = 10 * 60;

/** Six digits are few, so there must not be many tries: three for each code,
 *  and so many codes for an address. */
const TRIES = 3;
export const CODES_PER_HOUR = 5;

type Purpose = Exclude<OtpPurpose, "sign-in">;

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
export async function mailCode(
  pool: Pool,
  userId: string,
  purpose: Purpose,
  mail: { mailer: OtpMailer; reviewAccount?: ReviewAccount | null },
  now: Date,
): Promise<boolean> {
  const { rows } = await pool.query<{ email: string }>(
    `select email from "user" where id = $1`,
    [userId],
  );
  const email = rows[0]!.email;
  if (!(await mayMail(pool, email, purpose, now))) return false;
  const isReview = email === mail.reviewAccount?.email;
  const code = isReview
    ? mail.reviewAccount!.code
    : String(randomInt(1_000_000)).padStart(6, "0");
  await pool.query(
    `insert into mailed_code (user_id, purpose, code_hash, sent_at)
     values ($1, $2, $3, $4)
     on conflict (user_id, purpose) do update
       set code_hash = excluded.code_hash, sent_at = excluded.sent_at, tries = 0`,
    [userId, purpose, hash(code), now],
  );
  if (!isReview) await mail.mailer.send(email, code, purpose);
  return true;
}

export type CodeProblem = "wrong_code" | "code_expired" | "too_many_attempts";

/** Null if it is this one. That does not use it up. */
export async function checkCode(
  pool: Pool,
  userId: string,
  purpose: Purpose,
  code: string,
  now: Date,
): Promise<CodeProblem | null> {
  const { rows } = await pool.query<{
    is_right: boolean;
    sent_at: Date;
    tries: number;
  }>(
    `update mailed_code set tries = tries + (code_hash <> $3)::int
     where user_id = $1 and purpose = $2
     returning code_hash = $3 as is_right, sent_at, tries`,
    [userId, purpose, hash(code)],
  );
  const last = rows[0];
  if (
    !last ||
    now.getTime() - last.sent_at.getTime() > MAILED_CODE_TTL_SECONDS * 1000
  )
    return "code_expired";
  if (last.tries >= TRIES + (last.is_right ? 0 : 1)) return "too_many_attempts";
  return last.is_right ? null : "wrong_code";
}
