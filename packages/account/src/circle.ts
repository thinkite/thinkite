import { createHash, timingSafeEqual } from "node:crypto";
import type { ComputerKind } from "@thinkite/protocol";
import type { Pool, PoolClient } from "pg";

/**
 * How the devices of an account share secrets that this service cannot
 * read (packages/server/circle says how that is done). The service keeps
 * one encrypted box for each account and passes messages on. It knows who
 * may read and write them, but the devices do not rely on that.
 *
 * Only a device that has the key of the box may change it, let others in or
 * take them out. It shows that with a pass, which follows from the key; the
 * service keeps a hash. Whoever is only signed in can ask to be let in, or
 * start over (mailed-code.ts). It does not even hear who else is there.
 */
export const PASS_HEADER = "x-thinkite-pass";

export type DeviceKind = ComputerKind | "phone";

export const ASK_TTL_SECONDS = 15 * 60;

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
  kind: DeviceKind;
  message: string;
}

export interface Circle {
  /** Zero as long as there is no box. */
  epoch: number;
  version: number;
  box: string | null;
  /** The key of this epoch, for the device that asks. The rest says who wrote
   *  it, for one that does not know them. */
  letter: {
    from: string;
    text: string;
    address: string | null;
    vouchedBy: string | null;
    voucher: string | null;
  } | null;
  /** Only for devices that can let them in. */
  waiting: Asking[];
  /** Whether the account's devices can reach the one that asks. */
  isListed: boolean;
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

/** With a session the device is in until that ends, without one until it
 *  leaves or somebody takes it out. It is in one account at a time. */
export async function enterDevice(
  pool: Pool,
  device: {
    publicKey: string;
    address: string;
    name: string;
    kind: DeviceKind;
    userId: string;
    sessionId: string | null;
  },
): Promise<void> {
  await pool.query(
    "delete from computer where public_key = $1 and user_id <> $2",
    [device.publicKey, device.userId],
  );
  await pool.query(
    `insert into circle_device (public_key, address, name, kind, user_id, session_id)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (public_key) do update
       set address = excluded.address, name = excluded.name,
           kind = excluded.kind, session_id = excluded.session_id,
           user_id = excluded.user_id,
           letter = case when circle_device.user_id = excluded.user_id then circle_device.letter end,
           letter_from = case when circle_device.user_id = excluded.user_id then circle_device.letter_from end,
           message = null, answer = null, ask_expires_at = null`,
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

export async function accountOf(
  pool: Pool,
  publicKey: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ user_id: string }>(
    "select user_id from circle_device where public_key = $1",
    [publicKey],
  );
  return rows[0]?.user_id ?? null;
}

/** It says itself that it is in no account any more. */
export async function leaveCircle(
  pool: Pool,
  publicKey: string,
): Promise<void> {
  await transaction(pool, async (client) => {
    for (const table of ["circle_device", "computer"])
      await client.query(`delete from ${table} where public_key = $1`, [
        publicKey,
      ]);
  });
}

/** The box is left out if the device has this version already. A device needs
 *  no pass for it: one that has yet to read the letter has none. */
export async function readCircle(
  pool: Pool,
  userId: string,
  publicKey: string,
  known: number,
  pass: string | undefined,
  now: Date,
): Promise<Circle> {
  const { rows } = await pool.query<{
    epoch: number;
    version: number;
    pass_hash: string;
    box: string | null;
    letter: string | null;
    letter_from: string | null;
    address: string | null;
    vouched_by: string | null;
    voucher: string | null;
    is_listed: boolean;
  }>(
    `select c.epoch, c.version, c.pass_hash,
            case when c.version <> $3 then c.box end as box,
            d.letter, d.letter_from, w.address, w.vouched_by, w.voucher,
            exists (select 1 from computer
                    where user_id = $1 and public_key = $2) as is_listed
     from circle c join circle_device d on d.public_key = $2
       left join circle_device w
         on w.public_key = d.letter_from and w.user_id = $1
     where c.user_id = $1`,
    [userId, publicKey, known],
  );
  const row = rows[0];
  if (!row)
    return {
      epoch: 0,
      version: 0,
      box: null,
      letter: null,
      waiting: [],
      isListed: false,
    };
  const waiting = await pool.query<Asking>(
    `select public_key as "publicKey", address, name, kind, message
     from circle_device
     where user_id = $1 and message is not null and answer is null
       and ask_expires_at > $2 and public_key <> $3
     order by public_key`,
    [userId, now, publicKey],
  );
  return {
    epoch: row.epoch,
    version: row.version,
    box: row.box,
    letter:
      row.letter && row.letter_from
        ? {
            from: row.letter_from,
            text: row.letter,
            address: row.address,
            vouchedBy: row.vouched_by,
            voucher: row.voucher,
          }
        : null,
    waiting: fits(pass, row.pass_hash) ? waiting.rows : [],
    isListed: row.is_listed,
  };
}

/** Ends the sign-in of a device, and takes it off every list of the account. */
async function turnOut(
  client: PoolClient,
  userId: string,
  publicKey: string,
): Promise<void> {
  await client.query(
    `delete from session where "userId" = $1 and id in
       (select session_id from circle_device where public_key = $2 and user_id = $1)`,
    [userId, publicKey],
  );
  for (const table of ["circle_device", "computer", "pairing"]) {
    await client.query(
      `delete from ${table} where public_key = $1 and user_id = $2`,
      [publicKey, userId],
    );
  }
}

const fits = (pass: string | undefined, hash: string) => {
  const given = createHash("sha256")
    .update(pass ?? "")
    .digest();
  const known = Buffer.from(hash, "base64url");
  return given.length === known.length && timingSafeEqual(given, known);
};

/** Whether whoever has this pass has the key of the account's box. */
export async function hasKey(
  pool: Pool,
  userId: string,
  pass: string | undefined,
): Promise<boolean> {
  const { rows } = await pool.query<{ pass_hash: string }>(
    "select pass_hash from circle where user_id = $1",
    [userId],
  );
  return rows[0] !== undefined && fits(pass, rows[0].pass_hash);
}

/** Leaves an account to one device. */
async function turnOutOthers(
  client: PoolClient,
  userId: string,
  publicKey: string,
): Promise<void> {
  await client.query(
    `delete from session where "userId" = $1 and id is distinct from
       (select session_id from circle_device where public_key = $2 and user_id = $1)`,
    [userId, publicKey],
  );
  for (const table of ["circle_device", "computer", "pairing"]) {
    await client.query(
      `delete from ${table} where user_id = $1 and public_key <> $2`,
      [userId, publicKey],
    );
  }
}

/**
 * Stores the next version of the box, unless another device was faster. The
 * devices that stay get the key of a new epoch in `letters`, and those that
 * were removed are signed out. One that starts over is alone afterwards; the
 * caller has checked that it may.
 */
export async function writeCircle(
  pool: Pool,
  next: {
    userId: string;
    from: string;
    /** Of the box as it is. The first one needs none. */
    pass: string | undefined;
    isStartingOver: boolean;
    epoch: number;
    version: number;
    passHash: string;
    box: string;
    letters: Record<string, string>;
    removed: string[];
  },
): Promise<"written" | "outdated" | "not_let_in"> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{
      epoch: number;
      version: number;
      pass_hash: string;
    }>(
      "select epoch, version, pass_hash from circle where user_id = $1 for update",
      [next.userId],
    );
    const now = rows[0];
    const isNewKey = next.epoch !== now?.epoch;
    if (now) {
      const isNext =
        next.version === now.version + 1 &&
        next.epoch === now.epoch + (isNewKey ? 1 : 0) &&
        (isNewKey || !next.isStartingOver);
      if (!isNext) return "outdated";
      if (!next.isStartingOver && !fits(next.pass, now.pass_hash))
        return "not_let_in";
    } else if (next.version !== 1 || next.epoch !== 1) return "outdated";
    const { rowCount } = await client.query(
      now
        ? `update circle set epoch = $2, version = $3, pass_hash = $4, box = $5
           where user_id = $1`
        : `insert into circle (user_id, epoch, version, pass_hash, box)
           values ($1, $2, $3, $4, $5) on conflict (user_id) do nothing`,
      [next.userId, next.epoch, next.version, next.passHash, next.box],
    );
    if (rowCount !== 1) return "outdated";
    if (next.isStartingOver) {
      await turnOutOthers(client, next.userId, next.from);
      await client.query("delete from mailed_code where user_id = $1", [
        next.userId,
      ]);
      // It does not need to be let in any more.
      await client.query(
        "update circle_device set message = null, answer = null where public_key = $1",
        [next.from],
      );
    }
    if (isNewKey) {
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
      await turnOut(client, next.userId, device);
    }
    return "written";
  });
}

/** Asks to be let in, or asks again after an answer that did not fit. False
 *  if the device is in no account. */
export async function ask(
  pool: Pool,
  device: Asking,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update circle_device
     set address = $2, name = $3, kind = $4, message = $5, answer = null,
         ask_expires_at = $6
     where public_key = $1`,
    [
      device.publicKey,
      device.address,
      device.name,
      device.kind,
      device.message,
      new Date(now.getTime() + ASK_TTL_SECONDS * 1000),
    ],
  );
  return rowCount === 1;
}

/** One that has the key of the box needs a new box as well (`writeCircle`),
 *  or it could still read what it finds. */
export async function removeFromCircle(
  pool: Pool,
  userId: string,
  publicKey: string,
): Promise<void> {
  await transaction(pool, (client) => turnOut(client, userId, publicKey));
}

/** Whether the device still asks with this message. It gets one answer for
 *  each. */
export async function answerAsking(
  pool: Pool,
  answer: {
    userId: string;
    /** The device that answers. */
    from: string;
    publicKey: string;
    message: string;
    text: string;
    voucher: string;
  },
  now: Date,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update circle_device set answer = $4, vouched_by = $6, voucher = $7
     where public_key = $2 and message = $3 and answer is null
       and ask_expires_at > $5 and user_id = $1`,
    [
      answer.userId,
      answer.publicKey,
      answer.message,
      answer.text,
      now,
      answer.from,
      answer.voucher,
    ],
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
