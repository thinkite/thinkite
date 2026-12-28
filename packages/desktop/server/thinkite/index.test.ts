import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { connectServer } from "./index.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
  vi.unstubAllEnvs();
});

/**
 * A program of version 0.2.0 that writes down how it was called, and what it
 * takes for a server: `start` registers one of version 0.2.0. `running` is
 * the version of the one that is there before.
 */
async function computer(running: string | null) {
  const dir = await mkdtemp(join(tmpdir(), "thinkite-link-"));
  const file = join(dir, "state/thinkite/service.json");
  await mkdir(join(dir, "state/thinkite"), { recursive: true });
  const http = createServer(async (req, res) => {
    if (req.url !== "/api/info") return res.writeHead(404).end();
    res.end(await readFile(file, "utf8"));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const entry = (version: string, pid: number) =>
    JSON.stringify({ id: "svc", version, url, pid, password: "secret" });
  if (running !== null) await writeFile(file, entry(running, 1));

  const calls = join(dir, "calls");
  await writeFile(calls, "");
  const program = join(dir, "thinkite");
  await writeFile(
    program,
    `#!/bin/sh
echo "$1" >> "${calls}"
[ "$1" = --version ] && echo "thinkite 0.2.0"
[ "$1" = start ] && echo '${entry("0.2.0", 2)}' > "${file}"
exit 0
`,
    { mode: 0o755 },
  );
  vi.stubEnv("XDG_STATE_HOME", join(dir, "state"));
  vi.stubEnv("SHELL", "/bin/sh");
  vi.stubEnv("THINKITE_SERVER", "");
  const link = connectServer({ homeDir: join(dir, "home"), server: program });
  cleanup.push(() => {
    link.stop();
    http.closeAllConnections();
    http.close();
  });
  return {
    link,
    starts: async () =>
      (await readFile(calls, "utf8")).split("\n").filter((c) => c === "start")
        .length,
  };
}

describe("connectServer", () => {
  it.each(["0.2.0", "0.10.0"])(
    "uses a running server of version %s without starting one",
    async (version) => {
      const { link, starts } = await computer(version);
      expect(await link.server()).toMatchObject({ version, pid: 1 });
      expect(await link.server()).toMatchObject({ version, pid: 1 });
      expect(await starts()).toBe(0);
    },
  );

  it("has an older server replaced", async () => {
    const { link, starts } = await computer("0.1.9");
    expect(await link.server()).toMatchObject({ version: "0.2.0", pid: 2 });
    expect(await starts()).toBeGreaterThan(0);
  });

  it("starts one if there is none", async () => {
    const { link, starts } = await computer(null);
    expect(await link.server()).toMatchObject({ version: "0.2.0", pid: 2 });
    expect(await starts()).toBeGreaterThan(0);
  });
});
