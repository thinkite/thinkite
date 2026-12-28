import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { handOverSignIn } from "./old-sign-in.ts";

describe("the sign-in of an older version", () => {
  let home: string;
  let asked: Array<[string, unknown]>;
  const file = () => join(home, "account.json");
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "old-sign-in-"));
    asked = [];
    const session = { sealedToken: "nekot", userId: "ada", email: "a@x.org" };
    writeFileSync(file(), JSON.stringify({ version: 1, session, unlist: [] }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const handOver = (state: string, onSignIn: [number, object] = [200, {}]) =>
    handOverSignIn(
      home,
      async () => ({
        baseUrl: "http://server",
        username: "opencode",
        password: "p",
        version: "",
      }),
      async (sealed) => {
        if (sealed !== "nekot") throw new Error("not from this Mac");
        return "token";
      },
      (async (_: URL, init: RequestInit) => {
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        asked.push([init.method!, body]);
        const [status, answer] =
          init.method === "PUT" ? onSignIn : [200, { state }];
        return Response.json(answer, { status });
      }) as typeof fetch,
    );

  it("goes to the server", async () => {
    await handOver("signedOut");
    expect(asked).toEqual([
      ["GET", undefined],
      ["PUT", { userID: "ada", email: "a@x.org", session: "token" }],
    ]);
    expect(existsSync(file())).toBe(false);
    await handOver("signedOut");
    expect(asked).toHaveLength(2);
  });

  it("does not replace the one that the server has", async () => {
    await handOver("in");
    expect(asked).toEqual([["GET", undefined]]);
    expect(existsSync(file())).toBe(false);
  });

  it("waits for the next start while the account service does not answer", async () => {
    await expect(handOver("signedOut", [503, {}])).rejects.toThrow();
    expect(existsSync(file())).toBe(true);
  });

  it("is over if it was ended elsewhere or cannot be opened, and then nobody gets in", async () => {
    await handOver("signedOut", [400, { kind: "signed_out" }]);
    expect(asked.map(([method]) => method)).toEqual(["GET", "PUT", "DELETE"]);
    expect(existsSync(file())).toBe(false);
    asked = [];
    writeFileSync(
      file(),
      JSON.stringify({ session: { sealedToken: "x", userId: "", email: "" } }),
    );
    await handOver("signedOut");
    expect(asked.map(([method]) => method)).toEqual(["GET", "DELETE"]);
    expect(existsSync(file())).toBe(false);
  });
});
