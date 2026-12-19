import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { GitWatcher, isNoise } from "./git-watch.ts";

/**
 * Tests against a real repository in a tmpdir: the watcher is fs.watch plus
 * a filter, so what matters is what real git writes.
 *
 * The watch path gets two end-to-end cases (an edit and a reset outside the
 * app, then a read that must not signal) with a generous wait; debounce
 * timing is not pinned down beyond that.
 */
describe("GitWatcher", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sidecode-git-watch-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function initRepo(repoDir: string): void {
    // -b main avoids depending on the user's `init.defaultBranch` config.
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
    // Local identity so commits don't error on hosts without global config.
    execFileSync("git", ["config", "user.email", "test@sidecode.app"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "a.txt"), "x\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "first"], { cwd: repoDir });
  }

  /** Wait until no signal has arrived for `quietMs`; returns the count. */
  async function settle(count: () => number, quietMs = 1500): Promise<number> {
    let seen: number;
    do {
      seen = count();
      await new Promise((r) => setTimeout(r, quietMs));
    } while (count() !== seen);
    return seen;
  }

  /** Make `edit` until the watcher signals: on a loaded macOS runner the
   *  first events of a just-started FSEvents stream can be lost, and the
   *  60 s self-heal is too slow to wait for. Once a signal has arrived the
   *  stream is live, so later steps can make their change once. */
  async function editUntilSignalled(
    count: () => number,
    edit: () => void,
  ): Promise<void> {
    await vi.waitFor(
      () => {
        if (count() === 0) edit();
        expect(count()).toBeGreaterThan(0);
      },
      { timeout: 15_000, interval: 1000 },
    );
  }

  it("subscribe is pure registration — it queues no signal of its own", () => {
    vi.useFakeTimers();
    const w = new GitWatcher(dir);
    let signals = 0;
    const unsubscribe = w.subscribe(() => signals++);
    // Past the debounce, short of the self-heal tick.
    vi.advanceTimersByTime(5_000);
    expect(signals).toBe(0);
    unsubscribe();
    w.dispose();
  });

  it("signals a working-tree edit and an outside reset", async () => {
    initRepo(dir);
    const w = new GitWatcher(dir);
    let signals = 0;
    const unsubscribe = w.subscribe(() => signals++);
    await editUntilSignalled(
      () => signals,
      () => writeFileSync(path.join(dir, "a.txt"), "x\ny\nz\n"),
    );
    const afterEdit = await settle(() => signals);
    execFileSync("git", ["reset", "-q", "--hard"], { cwd: dir });
    await vi.waitFor(() => expect(signals).toBeGreaterThan(afterEdit), {
      timeout: 8000,
      interval: 100,
    });
    unsubscribe();
    w.dispose();
  }, 30_000);

  it("a read of the repository does not signal", async () => {
    initRepo(dir);
    const w = new GitWatcher(dir);
    let signals = 0;
    const unsubscribe = w.subscribe(() => signals++);
    await editUntilSignalled(
      () => signals,
      () => writeFileSync(path.join(dir, "a.txt"), "x\ny\n"),
    );
    // A retried edit may still be on its way; start counting once quiet.
    const settled = await settle(() => signals);
    // What a client does on each signal (through opencode): `git status`
    // locks the index and may rewrite it. Were that to signal, every read
    // would set off the next one.
    execFileSync("git", ["status"], { cwd: dir });
    await new Promise((r) => setTimeout(r, 2500));
    expect(signals).toBe(settled);
    unsubscribe();
    w.dispose();
  }, 30_000);

  it("signals every minute while subscribed, with no change at all", () => {
    vi.useFakeTimers();
    const w = new GitWatcher(dir);
    let signals = 0;
    const unsubscribe = w.subscribe(() => signals++);
    vi.advanceTimersByTime(59_000);
    expect(signals).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(signals).toBe(1);
    unsubscribe();
    vi.advanceTimersByTime(120_000);
    expect(signals).toBe(1);
    w.dispose();
  });

  it("isNoise drops object, log, index, lock and node_modules events", () => {
    expect(isNoise(".git/objects/ab/cdef")).toBe(true);
    expect(isNoise(".git/logs/HEAD")).toBe(true);
    expect(isNoise(".git/index")).toBe(true);
    expect(isNoise(".git/index.lock")).toBe(true);
    expect(isNoise(".git/refs/heads/main.lock")).toBe(true);
    expect(isNoise("node_modules/react/index.js")).toBe(true);
    expect(isNoise("packages/app/node_modules/x.js")).toBe(true);
    expect(isNoise(".git/HEAD")).toBe(false);
    expect(isNoise("bun.lock")).toBe(false);
    expect(isNoise(".git/refs/heads/main")).toBe(false);
    expect(isNoise("src/settings.ts")).toBe(false);
    expect(isNoise(null)).toBe(false);
  });

  it("dispose() is idempotent", () => {
    const w = new GitWatcher(dir);
    w.dispose();
    w.dispose();
    // subscribing after dispose throws — protects against stale callers.
    expect(() => w.subscribe(() => undefined)).toThrow();
  });
});
