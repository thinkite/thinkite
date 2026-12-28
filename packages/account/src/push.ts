import { ApnsClient, ApnsError, Errors, Host, Notification } from "apns2";
import type { Pool } from "pg";
import { isPublicKey } from "./device-key.ts";

/** The apps that can get notifications, and which of Apple's two services
 *  has the addresses of each. */
const APPS = {
  "dev.thinkite.ios": Host.production,
  "dev.thinkite.ios.preview": Host.production,
  "dev.thinkite.ios.dev": Host.development,
  "dev.thinkite.desktop": Host.production,
} as const;
export type PushApp = keyof typeof APPS;
export const PUSH_APPS = Object.keys(APPS) as PushApp[];

/** Where Apple reaches an app on a device. */
export interface PushAddress {
  app: PushApp;
  token: string;
}

export interface Push {
  title: string;
  text: string;
  /** For the app. It passes through Apple, so nothing secret. */
  data: Record<string, string>;
  /** A later one with the same id takes its place. */
  id: string;
  /** Not delivered after this. */
  expiresAt: Date;
}

export interface Pusher {
  /** False if there is no app at this address any more. */
  send(to: PushAddress, push: Push): Promise<boolean>;
}

export function applePusher(options: {
  team: string;
  keyId: string;
  signingKey: string;
}): Pusher {
  // A client keeps its proof of who we are: Apple refuses too many new ones.
  // The connection does not stay, as the function sleeps between requests.
  const connect = (host: string) =>
    new ApnsClient({ ...options, host, keepAlive: false });
  const clients = {
    [Host.production]: connect(Host.production),
    [Host.development]: connect(Host.development),
  };
  const gone: string[] = [Errors.unregistered, Errors.badDeviceToken];
  return {
    async send({ app, token }, { title, text, data, id, expiresAt }) {
      const notification = new Notification(token, {
        topic: app,
        alert: { title, body: text },
        sound: "default",
        // Expo gives the app what is in `body`.
        data: { body: data },
        collapseId: id,
        expiration: expiresAt,
      });
      try {
        await clients[APPS[app]].send(notification);
        return true;
      } catch (err) {
        if (err instanceof ApnsError && gone.includes(err.reason)) return false;
        throw err;
      }
    },
  };
}

/** Development only: prints what `xcrun simctl push` takes. */
export const consolePusher = (
  log: (line: string) => void = console.log,
): Pusher => ({
  async send({ app }, { title, text, data }) {
    const aps = { alert: { title, body: text }, sound: "default" };
    log(`[account] push to ${app}: ${JSON.stringify({ aps, body: data })}`);
    return true;
  },
});

/** A device has one app, and an app one address. `device` is the id of its
 *  session or the key of a computer. */
export async function setPushAddress(
  pool: Pool,
  userId: string,
  device: string,
  { app, token }: PushAddress,
): Promise<void> {
  await pool.query(
    "delete from push_address where session_id::text = $1 or public_key = $1",
    [device],
  );
  const column = isPublicKey(device) ? "public_key" : "session_id";
  await pool.query(
    `insert into push_address (token, app, user_id, ${column})
     values ($1, $2, $3, $4)
     on conflict (token) do update
       set app = excluded.app, user_id = excluded.user_id,
           session_id = excluded.session_id, public_key = excluded.public_key`,
    [token, app, userId, device],
  );
}

/** Tells all devices of an account. One that fails does not keep the rest from
 *  hearing it. */
export async function pushToAll(
  pool: Pool,
  pusher: Pusher,
  userId: string,
  push: Push,
): Promise<void> {
  const { rows } = await pool.query<PushAddress>(
    "select app, token from push_address where user_id = $1",
    [userId],
  );
  const tell = async (address: PushAddress) => {
    if (await pusher.send(address, push)) return;
    await pool.query("delete from push_address where token = $1", [
      address.token,
    ]);
  };
  await Promise.all(
    rows.map((address) =>
      tell(address).catch((err: unknown) =>
        console.warn("[account] a notification was not sent:", err),
      ),
    ),
  );
}
