import { ApnsClient, ApnsError, Errors, Host, Notification } from "apns2";
import type { Pool } from "pg";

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

export async function setPushAddress(
  pool: Pool,
  publicKey: string,
  address: PushAddress,
): Promise<void> {
  await pool.query("update circle_device set push = $2 where public_key = $1", [
    publicKey,
    address,
  ]);
}

/** Tells the other devices that are in the account. Never rejects: nobody
 *  waits for it, and one that fails does not keep the rest from hearing it. */
export async function tellOthers(
  pool: Pool,
  pusher: Pusher,
  from: { userId: string; publicKey: string },
  push: Push,
): Promise<void> {
  const failed = (err: unknown) =>
    console.warn("[account] a notification was not sent:", err);
  const tell = async (publicKey: string, address: PushAddress) => {
    if (await pusher.send(address, push)) return;
    await pool.query(
      "update circle_device set push = null where public_key = $1 and push = $2",
      [publicKey, address],
    );
  };
  try {
    const { rows } = await pool.query<{
      public_key: string;
      push: PushAddress;
    }>(
      `select public_key, push from circle_device
       where user_id = $1 and public_key <> $2 and push is not null`,
      [from.userId, from.publicKey],
    );
    await Promise.all(
      rows.map((row) => tell(row.public_key, row.push).catch(failed)),
    );
  } catch (err) {
    failed(err);
  }
}
