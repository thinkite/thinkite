// Apple's notifications for this Mac: somebody signed in to the account. The
// server keeps the sign-in, so it tells the account service where this app
// is reached. Only a build that Apple lets have notifications gets any.

import { pushNotifications } from "electron";
import { authorization } from "./thinkite/registry.ts";
import type { ResolveServer } from "./thinkite/service.ts";

/** macOS asks the user the first time, so not before they are signed in. */
export async function askForNotifications(
  resolve: ResolveServer,
): Promise<void> {
  const token = await pushNotifications.registerForAPNSNotifications();
  const conn = await resolve();
  const url = new URL("/api/experimental/remote/push", conn.baseUrl);
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      authorization: authorization(conn),
      "content-type": "application/json",
    },
    body: JSON.stringify({ app: "dev.thinkite.desktop", token }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`the server says ${res.status}`);
}
