import { deviceFromUserAgent } from "@thinkite/protocol";
import type { Pool } from "pg";
import { type Pusher, pushToAll } from "./push.ts";

/**
 * Whoever is signed in can control the computers of an account, so every
 * sign-in is told to the devices that are in it already. A computer gets in
 * with a sign-in of the user as well (pairing.ts), so there is nothing more
 * to tell when it is added.
 */
export interface NewSession {
  id: string;
  userId: string;
  userAgent?: string | null;
}

/** Nobody asks for this again. */
const TTL_MS = 24 * 60 * 60 * 1000;

/** Never rejects: nobody waits for it. */
export async function tellOfSignIn(
  session: NewSession,
  { pool, pusher }: { pool: Pool; pusher: Pusher | null },
): Promise<void> {
  if (!pusher) return;
  const { name } = deviceFromUserAgent(session.userAgent ?? null);
  await pushToAll(pool, pusher, session.userId, {
    title: "New sign-in",
    text: `Somebody signed in to your account ${name ? `on ${name}` : "in a web browser"}. If it wasn't you, remove the devices you don't know in Thinkite's settings.`,
    data: { kind: "sign-in" },
    id: session.id,
    expiresAt: new Date(Date.now() + TTL_MS),
  }).catch((err: unknown) =>
    console.warn("[account] nobody was told of a sign-in:", err),
  );
}
