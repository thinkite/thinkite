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
 * `computer` — one row per (account, computer) with remote control on.
 * The public key is not unique on its own: the same computer may be
 * listed by several accounts, and only the one signed in on it is let in
 * (the host checks that, not this table). There is no status column: a
 * row says "switched on", never "reachable".
 *
 * `pairing` — a computer that waits to be let into an account, for some
 * minutes (pairing.ts). `user_id` is who allowed it, and `epochs` the
 * accounts whose box it can open already.
 *
 * `circle` — the encrypted box of an account, and `circle_device` — the
 * devices that may ask for it (circle.ts). `message` to `ask_expires_at` are for as
 * long as one asks to be let in. `voucher` is what the device that let it in,
 * `vouched_by`, signed for those that do not know it yet.
 *
 * `mailed_code` — the codes for what being signed in is not enough for, and
 * `sent_mail` — all codes of the last hour (mailed-code.ts).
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
alter table pairing add column if not exists epochs jsonb not null default '{}';
alter table pairing add column if not exists ip text;
create table if not exists circle (
  user_id uuid primary key references "user" (id) on delete cascade,
  epoch integer not null,
  version integer not null,
  pass_hash text not null,
  box text not null
);
create table if not exists circle_device (
  public_key text primary key,
  address text not null,
  name text not null,
  kind text not null,
  user_id uuid not null references "user" (id) on delete cascade,
  session_id uuid references session (id) on delete cascade,
  letter text,
  letter_from text,
  message text,
  answer text,
  ask_expires_at timestamptz,
  vouched_by text,
  voucher text,
  created_at timestamptz not null default now()
);
create index if not exists circle_device_user on circle_device (user_id);
create table if not exists mailed_code (
  user_id uuid not null references "user" (id) on delete cascade,
  purpose text not null,
  code_hash text not null,
  sent_at timestamptz not null,
  tries integer not null default 0,
  primary key (user_id, purpose)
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
 * List the computer under the account, in the lowest color not taken, or
 * refresh its name and kind if it is already there. Returns null when the account is at `max` computers and
 * this would be one more.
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
  return rows[0] ? toComputer(rows[0]) : null;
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
}

/** Take a computer off every list it is on: it says itself that nobody can
 *  reach it any more. */
export async function forgetComputer(
  pool: Pool,
  publicKey: string,
): Promise<void> {
  await pool.query("delete from computer where public_key = $1", [publicKey]);
}

/** The account and all that hangs on it (foreign keys cascade). */
export async function deleteAccount(pool: Pool, userId: string): Promise<void> {
  await pool.query(`delete from "user" where id = $1`, [userId]);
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

/** Where the account is signed in: sessions, and computers, which have none.
 *  Newest first. `current` is the id of the one that asks. */
export async function listDevices(
  pool: Pool,
  userId: string,
  current: string,
): Promise<Array<Device & { publicKey: string | null }>> {
  const { rows } = await pool.query<{
    id: string;
    userAgent: string | null;
    name: string | null;
    createdAt: Date;
    publicKey: string | null;
  }>(
    `select s.id::text, s."userAgent", d.name, s."createdAt", d.public_key as "publicKey"
     from session s left join circle_device d on d.session_id = s.id
     where s."userId" = $1 and s."expiresAt" > now()
     union all
     select public_key, null, name, created_at, public_key
     from circle_device where user_id = $1 and session_id is null
     order by 4 desc, 1`,
    [userId],
  );
  return rows.map(({ userAgent, name, createdAt, ...row }) => {
    const app = deviceFromUserAgent(userAgent);
    return {
      ...row,
      ...app,
      name: name ?? app.name,
      createdAt: createdAt.toISOString(),
      current: row.id === current,
    };
  });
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
