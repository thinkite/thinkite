import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createServerStarter } from "./service.ts";

/** A program that writes down how it was called. */
async function program(rest: string) {
  const dir = await mkdtemp(join(tmpdir(), "thinkite-starter-"));
  const file = join(dir, "thinkite");
  const calls = join(dir, "calls");
  await writeFile(file, `#!/bin/sh\necho "$@" >> "${calls}"\n${rest}\n`, {
    mode: 0o755,
  });
  return { file, calls: () => readFile(calls, "utf8") };
}

describe("createServerStarter", () => {
  it("shares one `start` between those that ask at once", async () => {
    const { file, calls } = await program("sleep 0.1");
    const start = createServerStarter(file);
    await Promise.all([start(), start(), start()]);
    expect(await calls()).toBe("start\n");
    await start();
    expect(await calls()).toBe("start\nstart\n");
  });

  it("passes on why it did not start, and can try again", async () => {
    const { file, calls } = await program("echo 'Error: no luck' >&2; exit 1");
    const start = createServerStarter(file);
    await expect(start()).rejects.toThrow("Error: no luck");
    await expect(start()).rejects.toThrow("Error: no luck");
    expect(await calls()).toBe("start\nstart\n");
  });

  it("needs to know the program", async () => {
    await expect(createServerStarter(undefined)()).rejects.toThrow(
      "THINKITE_SERVER",
    );
  });
});
