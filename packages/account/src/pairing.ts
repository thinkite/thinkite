import { createHash, randomBytes, randomInt } from "node:crypto";
import type { ComputerKind } from "@thinkite/protocol";
import type { Pool } from "pg";
import { removeFromCircle } from "./circle.ts";

/**
 * How a computer without a screen gets into an account (`thinkite login`):
 * it asks for a code, somebody signed in opens the page (`/device` in packages/web),
 * sees which computer asks, and allows it. If one of their devices has to let
 * it in as well (circle.ts), the page allows it at once, and offers to take
 * that back.
 *
 * The computer learns only which account let it in. It gets no session: a
 * session can reach every computer of the account, which is more than a
 * server that others may break into should hold.
 */
export const PAIRING_TTL_SECONDS = 15 * 60;

/** Anybody can ask for a code, so this bounds what they can store, and what
 *  one of them can take from the others. */
const MAX_PAIRINGS = 10_000;
export const MAX_PAIRINGS_PER_IP = 10;

/** No vowels, so no words, and nothing that looks like something else. */
const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const LENGTH = 8;

const newCode = () =>
  Array.from({ length: LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join(
    "",
  );

/** A code as people type it: in any case, with or without the dash. */
export const readCode = (typed: string) =>
  typed.toUpperCase().replace(/[^A-Z]/g, "");

export const showCode = (code: string) =>
  `${code.slice(0, LENGTH / 2)}-${code.slice(LENGTH / 2)}`;

const hash = (secret: string) =>
  createHash("sha256").update(secret).digest("base64url");

export interface PairingComputer {
  publicKey: string;
  name: string;
  kind: ComputerKind;
}

/** By account, the epoch of the box whose key the computer still has. */
export type Epochs = Record<string, number>;

/** Null when too many are waiting already. A computer that asks again gets
 *  a new code, and its old one is worth nothing any more. */
export async function openPairing(
  pool: Pool,
  computer: PairingComputer & { epochs: Epochs; ip: string | null },
  now: Date,
): Promise<{ code: string; secret: string } | null> {
  const code = newCode();
  const secret = randomBytes(32).toString("base64url");
  await pool.query("delete from pairing where expires_at <= $1", [now]);
  const { rowCount } = await pool.query(
    `insert into pairing (code, public_key, secret_hash, name, kind, expires_at, epochs, ip)
     select $1, $2, $3, $4, $5, $6, $7, $8
     where (select count(*) from pairing) < $9
       and (select count(*) from pairing
            where ip is not distinct from $8 and public_key <> $2) < $10
     on conflict (public_key) do update
       set code = excluded.code, secret_hash = excluded.secret_hash,
           name = excluded.name, kind = excluded.kind,
           expires_at = excluded.expires_at, epochs = excluded.epochs,
           ip = excluded.ip,
           user_id = null`,
    [
      code,
      computer.publicKey,
      hash(secret),
      computer.name,
      computer.kind,
      new Date(now.getTime() + PAIRING_TTL_SECONDS * 1000),
      computer.epochs,
      computer.ip,
      MAX_PAIRINGS,
      MAX_PAIRINGS_PER_IP,
    ],
  );
  return rowCount === 1 ? { code, secret } : null;
}

/** A computer needs a code if the account $2 has a box (circle.ts) that it
 *  cannot open. */
const NEEDS_CODE = `exists (
  select 1 from circle c where c.user_id = $2
    and c.epoch is distinct from (epochs ->> c.user_id::text)::integer
) as "needsCode"`;

/** The computer that waits with this code, for the page to show. */
export async function waitingComputer(
  pool: Pool,
  code: string,
  userId: string,
  now: Date,
): Promise<{ name: string; kind: ComputerKind; needsCode: boolean } | null> {
  const { rows } = await pool.query<{
    name: string;
    kind: ComputerKind;
    needsCode: boolean;
  }>(
    `select name, kind, ${NEEDS_CODE} from pairing
     where code = $1 and user_id is null and expires_at > $3`,
    [code, userId, now],
  );
  return rows[0] ?? null;
}

/** Null if there was nothing left to allow. */
export async function allowPairing(
  pool: Pool,
  code: string,
  userId: string,
  now: Date,
): Promise<{ needsCode: boolean } | null> {
  const { rows } = await pool.query<{ needsCode: boolean }>(
    `update pairing set user_id = $2
     where code = $1 and user_id is null and expires_at > $3
     returning ${NEEDS_CODE}`,
    [code, userId, now],
  );
  return rows[0] ?? null;
}

/** Also takes a computer out again that was allowed, unless another device has
 *  answered it: then it may have the key of the box, and only the devices can
 *  take it out. Whoever has the code can do that: it only ever hits the
 *  computer that it was made for. */
export async function refusePairing(
  pool: Pool,
  code: string,
  now: Date,
): Promise<"refused" | "too_late" | null> {
  const { rows } = await pool.query<{
    public_key: string;
    user_id: string | null;
    is_answered: boolean;
  }>(
    `select public_key, user_id, exists (
       select 1 from circle_device d
       where d.public_key = p.public_key and d.answer is not null
     ) as is_answered
     from pairing p where code = $1 and expires_at > $2`,
    [code, now],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.is_answered) return "too_late";
  await pool.query("delete from pairing where code = $1", [code]);
  if (row.user_id) await removeFromCircle(pool, row.user_id, row.public_key);
  return "refused";
}

export type PairingState =
  | { status: "waiting" }
  | {
      status: "allowed";
      user: { id: string; email: string };
      computer: PairingComputer;
    };

/** For the computer, which alone knows the secret. It may ask again, because
 *  an answer can get lost. Null once somebody refused it or took it out, or
 *  its time is up. */
export async function pairingState(
  pool: Pool,
  code: string,
  secret: string,
  now: Date,
): Promise<PairingState | null> {
  const { rows } = await pool.query<{
    public_key: string;
    name: string;
    kind: ComputerKind;
    user_id: string | null;
    email: string | null;
  }>(
    `select p.public_key, p.name, p.kind, p.user_id, u.email
     from pairing p left join "user" u on u.id = p.user_id
     where p.code = $1 and p.secret_hash = $2 and p.expires_at > $3`,
    [code, hash(secret), now],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.user_id === null || row.email === null) return { status: "waiting" };
  return {
    status: "allowed",
    user: { id: row.user_id, email: row.email },
    computer: { publicKey: row.public_key, name: row.name, kind: row.kind },
  };
}
