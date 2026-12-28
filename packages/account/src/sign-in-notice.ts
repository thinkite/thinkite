import { deviceFromUserAgent } from "@thinkite/protocol";
import type { Pool } from "pg";
import type { ReviewAccount } from "./auth.ts";
import type { OtpMailer } from "./email.ts";
import { type Pusher, pushToAll } from "./push.ts";

/**
 * Whoever is signed in can control the computers of an account, so every
 * sign-in is told to the devices that are in it already, and to the user's
 * email address. A computer gets in with a sign-in of the user as well
 * (pairing.ts), so there is nothing more to tell when it is added.
 */
export interface NewSession {
  id: string;
  userId: string;
  userAgent?: string | null;
}

export interface SignIn {
  title: string;
  text: string;
}

/** Nobody asks for this again. */
const TTL_MS = 24 * 60 * 60 * 1000;

/** Never rejects: nobody waits for it. */
export async function tellOfSignIn(
  session: NewSession,
  deps: {
    pool: Pool;
    mailer: OtpMailer;
    pusher: Pusher | null;
    reviewAccount?: ReviewAccount | null;
  },
): Promise<void> {
  const failed = (err: unknown) =>
    console.warn("[account] nobody was told of a sign-in:", err);
  try {
    const { rows } = await deps.pool.query<{ email: string }>(
      `select email from "user" u where id = $1 and (
         exists (select 1 from computer where user_id = u.id)
         or exists (select 1 from session
                    where "userId" = u.id and id::text <> $2 and "expiresAt" > now())
       )`,
      [session.userId, session.id],
    );
    const email = rows[0]?.email;
    // The first device of an account is nothing to tell anybody of.
    if (!email) return;
    const { name } = deviceFromUserAgent(session.userAgent ?? null);
    const told = {
      title: "New sign-in",
      text: `Somebody signed in to your account ${name ? `on ${name}` : "in a web browser"}. If it wasn't you, remove the devices you don't know in Thinkite's settings.`,
    };
    const push = {
      ...told,
      data: { kind: "sign-in" },
      id: session.id,
      expiresAt: new Date(Date.now() + TTL_MS),
    };
    await Promise.all([
      deps.pusher &&
        pushToAll(deps.pool, deps.pusher, session.userId, push).catch(failed),
      email !== deps.reviewAccount?.email &&
        deps.mailer.tellSignIn(email, told).catch(failed),
    ]);
  } catch (err) {
    failed(err);
  }
}
