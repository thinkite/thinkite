import { createHash } from "node:crypto";
import type { ComputerKind } from "@thinkite/protocol";
import type { Pool, PoolClient } from "pg";

/**
 * How the devices of an account share secrets that this service cannot
 * read (packages/server/circle says how that is done). The service keeps
 * one encrypted box for each account and passes messages on. It knows who
 * may read and write them, but the devices do not rely on that.
 */
export const ASK_TTL_SECONDS = 15 * 60;

/** Computers in no account can ask too, so this bounds what they store. */
export const MAX_STRANGERS = 1000;

/** Anybody can ask with the address of somebody else, whose devices then
 *  show it. This many in the time that a request lives. */
export const MAX_STRANGERS_PER_EMAIL = 5;

/** The exact bytes a device signs with every request. Must match
 *  `circle/service.rs` in packages/server. */
export const requestMessage = (request: {
  method: string;
  path: string;
  body: string;
  publicKey: string;
  issuedAt: number;
}) =>
  [
    "thinkite-request-v1",
    request.method,
    request.path,
    createHash("sha256").update(request.body).digest("base64url"),
    request.publicKey,
    String(request.issuedAt),
  ].join("\n");

/** A device that asks to be let in, as the others see it. */
export interface Asking {
  publicKey: string;
  address: string;
  name: string;
  kind: ComputerKind;
  message: string;
}

export interface Circle {
  /** Zero as long as there is no box. */
  epoch: number;
  version: number;
  box: string | null;
  /** The key of this epoch, for the device that asks. */
  letter: { from: string; text: string } | null;
  waiting: Asking[];
}

async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

/** Ties a device to the sign-in it has: when that ends, it is out. */
export async function enterDevice(
  pool: Pool,
  device: {
    publicKey: string;
    address: string;
    name: string;
    kind: ComputerKind;
    userId: string;
    sessionId: string;
  },
): Promise<void> {
  await pool.query(
    `insert into circle_device (public_key, address, name, kind, user_id, session_id)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (public_key) do update
       set address = excluded.address, name = excluded.name,
           kind = excluded.kind, session_id = excluded.session_id,
           user_id = excluded.user_id,
           letter = case when circle_device.user_id = excluded.user_id then circle_device.letter end,
           letter_from = case when circle_device.user_id = excluded.user_id then circle_device.letter_from end,
           email = null, message = null, answer = null, answer_user = null,
           ignored = false, ask_expires_at = null`,
    [
      device.publicKey,
      device.address,
      device.name,
      device.kind,
      device.userId,
      device.sessionId,
    ],
  );
}

/** The web page let the computer into an account (pairing.ts). It goes on
 *  asking for the key. */
export async function adoptDevice(
  pool: Pool,
  publicKey: string,
  userId: string,
): Promise<void> {
  await pool.query(
    `update circle_device set user_id = $2, email = null, answer = null, answer_user = null
     where public_key = $1`,
    [publicKey, userId],
  );
}

export async function accountOf(
  pool: Pool,
  publicKey: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ user_id: string | null }>(
    "select user_id from circle_device where public_key = $1",
    [publicKey],
  );
  return rows[0]?.user_id ?? null;
}

export async function leaveCircle(
  pool: Pool,
  publicKey: string,
): Promise<void> {
  await pool.query("delete from circle_device where public_key = $1", [
    publicKey,
  ]);
}

/** Devices that ask to be let into the account $1: those signed in to it,
 *  and computers that were given its address. */
const ASKS_FOR = `(user_id = $1 or (user_id is null and
  email = (select lower(u.email) from "user" u where u.id = $1)))`;

/** The box is left out if the device has this version already. */
export async function readCircle(
  pool: Pool,
  userId: string,
  publicKey: string,
  known: number,
  now: Date,
): Promise<Circle> {
  const { rows } = await pool.query<{
    epoch: number;
    version: number;
    box: string | null;
    letter: string | null;
    letter_from: string | null;
  }>(
    `select c.epoch, c.version, case when c.version <> $3 then c.box end as box,
            d.letter, d.letter_from
     from circle c join circle_device d on d.public_key = $2 where c.user_id = $1`,
    [userId, publicKey, known],
  );
  const waiting = await pool.query<Asking>(
    `select public_key as "publicKey", address, name, kind, message
     from circle_device
     where ${ASKS_FOR} and message is not null and answer is null
       and not ignored and ask_expires_at > $2 and public_key <> $3
     order by public_key`,
    [userId, now, publicKey],
  );
  const row = rows[0];
  return {
    epoch: row?.epoch ?? 0,
    version: row?.version ?? 0,
    box: row?.box ?? null,
    letter:
      row?.letter && row.letter_from
        ? { from: row.letter_from, text: row.letter }
        : null,
    waiting: waiting.rows,
  };
}

/**
 * Puts in the next box. Only the one that follows on the current one is
 * taken, so that of two devices that change something at once, one has to
 * look again. With a new epoch come letters for the devices that stay, and
 * those that were removed are signed out.
 */
export async function writeCircle(
  pool: Pool,
  next: {
    userId: string;
    from: string;
    epoch: number;
    version: number;
    box: string;
    letters: Record<string, string>;
    removed: string[];
  },
): Promise<boolean> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ epoch: number }>(
      "select epoch from circle where user_id = $1 for update",
      [next.userId],
    );
    const { rowCount } =
      next.version === 1
        ? await client.query(
            `insert into circle (user_id, epoch, version, box) values ($1, $2, 1, $3)
             on conflict (user_id) do nothing`,
            [next.userId, next.epoch, next.box],
          )
        : await client.query(
            `update circle set epoch = $2, version = $3, box = $4
             where user_id = $1 and version = $3 - 1 and $2 - epoch in (0, 1)`,
            [next.userId, next.epoch, next.version, next.box],
          );
    if (rowCount !== 1) return false;
    if (rows[0]?.epoch !== next.epoch) {
      await client.query(
        "update circle_device set letter = null, letter_from = null where user_id = $1",
        [next.userId],
      );
    }
    for (const [device, letter] of Object.entries(next.letters)) {
      await client.query(
        `update circle_device set letter = $3, letter_from = $4
         where public_key = $1 and user_id = $2`,
        [device, next.userId, letter, next.from],
      );
    }
    for (const device of next.removed) {
      await client.query(
        `delete from session where "userId" = $1 and id in
           (select session_id from circle_device where public_key = $2 and user_id = $1)`,
        [next.userId, device],
      );
      await client.query(
        "delete from circle_device where public_key = $1 and user_id = $2",
        [device, next.userId],
      );
      await client.query(
        "delete from computer where public_key = $1 and user_id = $2",
        [device, next.userId],
      );
    }
    return true;
  });
}

/**
 * Asks to be let in, or asks again after an answer that did not fit. A
 * computer that is in no account says whose it wants to be in. The result
 * is the same whether there is such an account or not. False when too many
 * wait. Who was ignored stays so until the time of the request is up.
 */
export async function ask(
  pool: Pool,
  device: Asking,
  email: string | null,
  now: Date,
): Promise<boolean> {
  await pool.query(
    "delete from circle_device where user_id is null and ask_expires_at <= $1",
    [now],
  );
  const { rowCount } = await pool.query(
    `insert into circle_device as d
       (public_key, address, name, kind, message, ask_expires_at, email)
     select $1::text, $2, $3, $4, $5, $6::timestamptz, $7::text
     where exists (select 1 from circle_device where public_key = $1 and user_id is not null)
       or ($7 is not null
         and (select count(*) from circle_device
              where user_id is null and public_key <> $1) < $9
         and (select count(*) from circle_device
              where user_id is null and public_key <> $1 and email = $7) < $10)
     on conflict (public_key) do update
       set address = excluded.address, name = excluded.name,
           kind = excluded.kind, message = excluded.message,
           email = case when d.user_id is null then excluded.email end,
           answer = null, answer_user = null,
           ignored = d.ignored and d.ask_expires_at > $8,
           ask_expires_at = case when d.ignored and d.ask_expires_at > $8
             then d.ask_expires_at else excluded.ask_expires_at end`,
    [
      device.publicKey,
      device.address,
      device.name,
      device.kind,
      device.message,
      new Date(now.getTime() + ASK_TTL_SECONDS * 1000),
      email,
      now,
      MAX_STRANGERS,
      MAX_STRANGERS_PER_EMAIL,
    ],
  );
  return rowCount === 1;
}

/** Somebody of the account says that the device is not theirs. It is not
 *  told: that would say whether there is an account with this address. */
export async function ignoreAsking(
  pool: Pool,
  userId: string,
  publicKey: string,
): Promise<void> {
  await pool.query(
    `update circle_device set ignored = true
     where ${ASKS_FOR} and public_key = $2 and message is not null`,
    [userId, publicKey],
  );
}

/** Whether the device still asks with this message. It gets one answer for
 *  each. */
export async function answerAsking(
  pool: Pool,
  answer: { userId: string; publicKey: string; message: string; text: string },
  now: Date,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update circle_device set answer = $4, answer_user = $1
     where public_key = $2 and message = $3 and answer is null
       and not ignored and ask_expires_at > $5 and ${ASKS_FOR}`,
    [answer.userId, answer.publicKey, answer.message, answer.text, now],
  );
  return rowCount === 1;
}

/** What the device asked for so far. Null once its time is up. */
export async function hearAnswer(
  pool: Pool,
  publicKey: string,
  now: Date,
): Promise<{ answer: string | null } | null> {
  const { rows } = await pool.query<{ answer: string | null }>(
    `select answer from circle_device
     where public_key = $1 and message is not null and ask_expires_at > $2`,
    [publicKey, now],
  );
  return rows[0] ?? null;
}

/** The answer fitted: the device knows from it which account it is in. */
export async function acceptAnswer(
  pool: Pool,
  publicKey: string,
  userId: string,
): Promise<{ wasStranger: boolean; email: string; device: Asking } | null> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<
      Asking & { user_id: string | null; email: string }
    >(
      `select d.public_key as "publicKey", d.address, d.name, d.kind, d.message, d.user_id, u.email
       from circle_device d join "user" u on u.id = d.answer_user
       where d.public_key = $1 and d.answer_user = $2 for update of d`,
      [publicKey, userId],
    );
    const row = rows[0];
    if (!row) return null;
    await client.query(
      `update circle_device set user_id = $2, email = null, message = null,
         answer = null, answer_user = null, ask_expires_at = null
       where public_key = $1`,
      [publicKey, userId],
    );
    const { user_id, email, ...device } = row;
    return { wasStranger: user_id === null, email, device };
  });
}
