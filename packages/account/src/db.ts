import {
  type Computer,
  type ComputerKind,
  type Device,
  deviceFromUserAgent,
} from "@thinkite/protocol";
import type { BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import type { Pool } from "pg";

/**
 * The tables Thinkite adds next to Better Auth's own.
 *
 * `computer` — one row per computer in an account, which its devices can
 * reach. A computer that gets into another account leaves the first. There is
 * no status column: a row does not say "reachable".
 *
 * `pairing` — a computer that waits to be let into an account, for some
 * minutes (pairing.ts). `user_id` is who allowed it.
 *
 * `push_address` — where Apple reaches the app of a device (push.ts): a phone
 * has a session, a computer its key.
 *
 * `delete_code` — the codes to delete an account with, and `sent_mail` — all
 * codes of the last hour (mailed-code.ts).
 */
const OWN_SCHEMA = `
create table if not exists computer (
  user_id uuid not null references "user" (id) on delete cascade,
  public_key text not null,
  name text not null,
  kind text not null,
  color integer not null,
  created_at timestamptz not null default now(),
  primary key (user_id, public_key)
);
create table if not exists pairing (
  code text primary key,
  public_key text not null unique,
  secret_hash text not null,
  name text not null,
  kind text not null,
  user_id uuid references "user" (id) on delete cascade,
  expires_at timestamptz not null
);
alter table pairing add column if not exists ip text;
create table if not exists push_address (
  token text primary key,
  app text not null,
  user_id uuid not null references "user" (id) on delete cascade,
  session_id uuid references session (id) on delete cascade,
  public_key text,
  foreign key (user_id, public_key)
    references computer (user_id, public_key) on delete cascade
);
create index if not exists push_address_user on push_address (user_id);
create table if not exists delete_code (
  user_id uuid primary key references "user" (id) on delete cascade,
  code_hash text not null,
  sent_at timestamptz not null,
  tries integer not null default 0
);
create table if not exists sent_mail (
  email text not null,
  purpose text not null,
  sent_at timestamptz not null
);
create index if not exists sent_mail_email on sent_mail (email, purpose);
`;

/** Bring the database up to date: Better Auth's tables, then ours. Safe
 *  to run again; returns the Better Auth tables it had to create. */
export async function migrate(
  pool: Pool,
  authOptions: BetterAuthOptions,
): Promise<{ created: string[] }> {
  const plan = await getMigrations(authOptions);
  await plan.runMigrations();
  await pool.query(OWN_SCHEMA);
  return { created: plan.toBeCreated.map((t) => t.table) };
}

interface ComputerRow {
  public_key: string;
  name: string;
  kind: ComputerKind;
  color: number;
  created_at: Date;
}

const toComputer = (row: ComputerRow): Computer => ({
  publicKey: row.public_key,
  name: row.name,
  kind: row.kind,
  color: row.color,
  createdAt: row.created_at.toISOString(),
});

export async function listComputers(
  pool: Pool,
  userId: string,
): Promise<Computer[]> {
  const { rows } = await pool.query<ComputerRow>(
    `select public_key, name, kind, color, created_at from computer
     where user_id = $1 order by created_at, public_key`,
    [userId],
  );
  return rows.map(toComputer);
}

/**
 * Put the computer into the account, and out of any other, in the lowest color
 * not taken, or refresh its name and kind if it is already there. Returns null
 * when the account is at `max` computers and this would be one more.
 */
export async function registerComputer(
  pool: Pool,
  entry: {
    userId: string;
    publicKey: string;
    name: string;
    kind: ComputerKind;
    max: number;
  },
): Promise<Computer | null> {
  const { rows } = await pool.query<ComputerRow>(
    `insert into computer (user_id, public_key, name, kind, color)
     select $1, $2, $3, $4, (
       select min(c) from generate_series(0, $5::int) as c
       where c not in (select color from computer where user_id = $1)
     )
     where exists (select 1 from computer where user_id = $1 and public_key = $2)
        or (select count(*) from computer where user_id = $1) < $5::int
     on conflict (user_id, public_key) do update
       set name = excluded.name, kind = excluded.kind
     returning public_key, name, kind, color, created_at`,
    [entry.userId, entry.publicKey, entry.name, entry.kind, entry.max],
  );
  if (!rows[0]) return null;
  await pool.query(
    "delete from computer where public_key = $1 and user_id <> $2",
    [entry.publicKey, entry.userId],
  );
  return toComputer(rows[0]);
}

/** The account that a computer is in. */
export async function accountOf(
  pool: Pool,
  publicKey: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ user_id: string }>(
    "select user_id from computer where public_key = $1",
    [publicKey],
  );
  return rows[0]?.user_id ?? null;
}

export async function removeComputer(
  pool: Pool,
  userId: string,
  publicKey: string,
): Promise<void> {
  await pool.query(
    "delete from computer where user_id = $1 and public_key = $2",
    [userId, publicKey],
  );
  // Or it could come back with the code that it got in with.
  await pool.query(
    "delete from pairing where user_id = $1 and public_key = $2",
    [userId, publicKey],
  );
}

/** Take a computer out of its account: it says itself that the user signed
 *  out. */
export async function forgetComputer(
  pool: Pool,
  publicKey: string,
): Promise<void> {
  await pool.query("delete from computer where public_key = $1", [publicKey]);
}

export async function hasComputer(
  pool: Pool,
  userId: string,
  publicKey: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    "select 1 from computer where user_id = $1 and public_key = $2",
    [userId, publicKey],
  );
  return rowCount === 1;
}

/** The account and all that hangs on it (foreign keys cascade). */
export async function deleteAccount(pool: Pool, userId: string): Promise<void> {
  await pool.query(`delete from "user" where id = $1`, [userId]);
}

/** Where the account is signed in: sessions, and computers, which have none.
 *  Newest first. `current` is the id of the one that asks. */
export async function listDevices(
  pool: Pool,
  userId: string,
  current: string,
): Promise<Device[]> {
  const { rows } = await pool.query<{
    id: string;
    userAgent: string | null;
    name: string | null;
    createdAt: Date;
  }>(
    `select id::text, "userAgent", null as name, "createdAt" from session
     where "userId" = $1 and "expiresAt" > now()
     union all
     select public_key, null, name, created_at from computer where user_id = $1
     order by 4 desc, 1`,
    [userId],
  );
  return rows.map(({ id, userAgent, name, createdAt }) => {
    const app = deviceFromUserAgent(userAgent);
    return {
      id,
      ...app,
      name: name ?? app.name,
      createdAt: createdAt.toISOString(),
      current: id === current,
    };
  });
}

/** Forget the sign-ins, of any account, that no longer work. */
export async function removeExpiredSessions(pool: Pool): Promise<void> {
  await pool.query(`delete from session where "expiresAt" <= now()`);
}

/** End one of the account's sessions. The id is compared as text, so one
 *  that is no uuid matches nothing instead of failing the query. */
export async function removeDevice(
  pool: Pool,
  userId: string,
  id: string,
): Promise<void> {
  await pool.query(
    `delete from session where "userId" = $1 and id::text = $2`,
    [userId, id],
  );
}
