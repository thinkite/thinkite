// Apple's notifications for this Mac: a device wants to be let in. The
// server keeps the sign-in, so it tells the account service where this app
// is reached. Only a build that Apple lets have notifications gets any.

import { pushNotifications } from "electron";
import { authorization } from "./thinkite/events.ts";
import type { ResolveServer } from "./thinkite/service.ts";

async function tell(
  resolve: ResolveServer,
  method: string,
  path: string,
  body?: object,
): Promise<void> {
  const conn = await resolve();
  const res = await fetch(new URL(path, conn.baseUrl), {
    method,
    headers: {
      authorization: authorization(conn),
      "content-type": "application/json",
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`the server says ${res.status}`);
}

/** The server looks who is waiting when one arrives, and the window hears it
 *  from there. */
export function followNotifications(resolve: ResolveServer): void {
  pushNotifications.on("received-apns-notification", () => {
    tell(resolve, "POST", "/api/experimental/circle/sync").catch((e: unknown) =>
      console.warn(`[desktop] nobody looked who waits: ${e}`),
    );
  });
}

/** macOS asks the user the first time, so not before they are signed in. */
export async function askForNotifications(
  resolve: ResolveServer,
): Promise<void> {
  const token = await pushNotifications.registerForAPNSNotifications();
  await tell(resolve, "PUT", "/api/experimental/circle/push", {
    app: "dev.thinkite.desktop",
    token,
  });
}
