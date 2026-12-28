import { createHash, randomInt } from "node:crypto";
import type { Pool } from "pg";
import type { ReviewAccount } from "./auth.ts";
import type { OtpMailer } from "./email.ts";

/**
 * A device that has lost all others can make a new box for the account
 * (circle.ts), which signs the others out and gives up the keys in the old
 * box. Being signed in is not enough for that: a computer gets into an
 * account with a click on a page. So the user needs a code from their email,
 * however they sign in. It is good for nothing else.
 */
export const START_OVER_TTL_SECONDS = 10 * 60;

/** Six digits are few, so there must not be many tries. */
const TRIES = 3;
const CODES_PER_HOUR = 5;

const hash = (code: string) =>
  createHash("sha256").update(code).digest("base64url");

/** False if there were too many already. */
export async function mailStartOver(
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
  const isReview = email === mail.reviewAccount?.email;
  const code = isReview
    ? mail.reviewAccount!.code
    : String(randomInt(1_000_000)).padStart(6, "0");
  await pool.query(
    "delete from start_over where user_id = $1 and sent_at <= $2",
    [userId, new Date(now.getTime() - 60 * 60 * 1000)],
  );
  const { rowCount } = await pool.query(
    `insert into start_over (user_id, code_hash, sent_at)
     select $1, $2, $3
     where (select count(*) from start_over where user_id = $1) < $4
     on conflict do nothing`,
    [userId, hash(code), now, CODES_PER_HOUR],
  );
  if (rowCount !== 1) return false;
  if (!isReview) await mail.mailer.send(email, code, "start-over");
  return true;
}

export type CodeProblem = "wrong_code" | "code_expired" | "too_many_attempts";

/** Only the last code counts. Null if it is this one. */
export async function checkStartOver(
  pool: Pool,
  userId: string,
  code: string,
  now: Date,
): Promise<CodeProblem | null> {
  const { rows } = await pool.query<{
    code_hash: string;
    sent_at: Date;
    tries: number;
  }>(
    `update start_over set tries = tries + 1
     where user_id = $1
       and sent_at = (select max(sent_at) from start_over where user_id = $1)
     returning code_hash, sent_at, tries`,
    [userId],
  );
  const last = rows[0];
  if (
    !last ||
    now.getTime() - last.sent_at.getTime() > START_OVER_TTL_SECONDS * 1000
  )
    return "code_expired";
  if (last.tries > TRIES) return "too_many_attempts";
  return last.code_hash === hash(code) ? null : "wrong_code";
}
