// Up to 0.6 the app had a sign-in of its own, in $THINKITE_HOME/account.json.
// Now the server has the only one on this computer, which `thinkite login`
// uses as well. This hands the old one over, so that nobody has to sign in
// again.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { authorization } from "./thinkite/registry.ts";
import type { ResolveServer } from "./thinkite/service.ts";

interface AccountFile {
  session: { sealedToken: string; userId: string; email: string } | null;
}

export async function handOverSignIn(
  home: string,
  resolve: ResolveServer,
  /** Electron's safeStorage. */
  unseal: (sealed: string) => Promise<string>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const path = join(home, "account.json");
  if (!existsSync(path)) return;
  const conn = await resolve();
  const ask = async (method: string, body?: object) => {
    const url = new URL("/api/experimental/remote", conn.baseUrl);
    const res = await fetchImpl(url, {
      method,
      headers: {
        authorization: authorization(conn),
        "content-type": "application/json",
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const told = (await res.json()) as { email?: string; kind?: string };
    return { isDone: res.ok, ...told };
  };
  let session: { userID: string; email: string; session: string } | null = null;
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as AccountFile;
    if (file.session)
      session = {
        userID: file.session.userId,
        email: file.session.email,
        session: await unseal(file.session.sealedToken),
      };
  } catch {
    // A home copied from another Mac, say. The user signs in again.
  }
  const now = await ask("GET");
  if (!now.isDone) throw new Error("the server has no account to offer");
  // Else the user signed in with a newer version already.
  if (!now.email) {
    const told = session && (await ask("PUT", session));
    if (told && !told.isDone && told.kind !== "signed_out")
      // Perhaps there is no network. The next start tries again.
      throw new Error("the account service did not take the sign-in");
    // This Mac may still be in the account of whoever was signed in.
    if (!told?.isDone) await ask("DELETE");
  }
  rmSync(path, { force: true });
}
