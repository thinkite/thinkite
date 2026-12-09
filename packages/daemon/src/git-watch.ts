import { type FSWatcher, watch as fsWatch } from "node:fs";
import path from "node:path";

/**
 * Per-`cwd` change signal for a folder's repository.
 *
 * Clients read the repository (branch, counts, diff) from opencode's `vcs`,
 * which pushes no event when files change. This watcher is that event: it
 * says "something changed, read again" and nothing else. It runs no git.
 *
 *   - **Recursive fs.watch** on the whole `cwd` (FSEvents on macOS, one
 *     stream however big the tree), so the signal follows the agent's edits
 *     and whatever the user does outside the app — `git reset --hard`,
 *     `stash`, a branch switch, a commit — within the debounce. Events
 *     from `.git/objects`, `.git/logs`, `.git/index`, git's `.lock` files
 *     and `node_modules` are dropped (see `isNoise`): they never change
 *     what a client reads on their own, they are most of the noise during
 *     an install or a fetch, and git touches the index on every read.
 *   - **500ms debounce** absorbs the storm of writes an agent's edits or a
 *     checkout make, into one signal.
 *   - **60s self-heal tick** signals regardless of watch state, for
 *     whatever the watch misses: a worktree whose `.git` lives elsewhere,
 *     or a watch that could not start.
 *
 * Lifecycle: the watch starts lazily on first `subscribe()` and shuts
 * down on the last `unsubscribe()` (or `dispose()`).
 */

const DEBOUNCE_MS = 500;
const SELF_HEAL_INTERVAL_MS = 60_000;

export type GitChangeListener = () => void;

export class GitWatcher {
  private readonly cwd: string;
  private listeners = new Set<GitChangeListener>();
  private treeWatcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private selfHealTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  /** Add a listener. First subscriber starts the watch. The listener fires
   *  only on changes after this call, never for the current state. Returns
   *  an unsubscribe function. */
  subscribe(listener: GitChangeListener): () => void {
    if (this.disposed) throw new Error("GitWatcher is disposed");
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.startWatching();
    return () => this.unsubscribe(listener);
  }

  unsubscribe(listener: GitChangeListener): void {
    this.listeners.delete(listener);
    if (this.listeners.size === 0) this.stopWatching();
  }

  /** Free all resources. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.stopWatching();
  }

  private startWatching(): void {
    if (this.disposed) return;
    try {
      this.treeWatcher = fsWatch(
        this.cwd,
        { recursive: true },
        (_event, filename) => {
          if (!isNoise(filename)) this.onWatchEvent();
        },
      );
    } catch {
      // The folder may be gone; the self-heal tick keeps signalling.
    }
    this.selfHealTimer = setInterval(
      () => this.notify(),
      SELF_HEAL_INTERVAL_MS,
    );
  }

  private stopWatching(): void {
    this.treeWatcher?.close();
    this.treeWatcher = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.selfHealTimer) clearInterval(this.selfHealTimer);
    this.debounceTimer = null;
    this.selfHealTimer = null;
  }

  private onWatchEvent(): void {
    if (this.disposed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.notify();
    }, DEBOUNCE_MS);
  }

  private notify(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // A misbehaving listener mustn't take down siblings.
      }
    }
  }

  /** Strictly for tests — number of currently-attached listeners. */
  listenerCount(): number {
    return this.listeners.size;
  }
}

/** Watch events that never change what a client reads on their own.
 *  `filename` is relative to the watched folder; null when the platform
 *  doesn't say. `.git/index` and the `.lock` files git takes while it works
 *  change on every read (`git status` locks the index and may rewrite it),
 *  so counting them would make each client's read set off the next signal.
 *  What a client reads compares the working tree with a commit, which the
 *  index doesn't enter into; what does change it (a file, HEAD, a ref) has
 *  its own event. */
export function isNoise(filename: string | Buffer | null): boolean {
  if (filename === null) return false;
  const rel = filename.toString().split(path.sep).join("/");
  return (
    rel.startsWith(".git/objects/") ||
    rel.startsWith(".git/logs/") ||
    rel === ".git/index" ||
    (rel.startsWith(".git/") && rel.endsWith(".lock")) ||
    rel === "node_modules" ||
    rel.startsWith("node_modules/") ||
    rel.includes("/node_modules/")
  );
}

/**
 * Per-daemon registry mapping `cwd` → `GitWatcher`. Multiple subscribers
 * (different connections / different sessions on the same cwd) share one
 * underlying watch. The watcher closes its fs.watch handle when its last
 * subscriber leaves, but the instance stays in the map for the next one.
 */
export class GitWatcherRegistry {
  private readonly watchers = new Map<string, GitWatcher>();

  getOrCreate(cwd: string): GitWatcher {
    let w = this.watchers.get(cwd);
    if (w === undefined) {
      w = new GitWatcher(cwd);
      this.watchers.set(cwd, w);
    }
    return w;
  }

  /** Dispose all watchers + drop the map. Called on daemon shutdown. */
  disposeAll(): void {
    for (const w of this.watchers.values()) w.dispose();
    this.watchers.clear();
  }

  /** Tests only. */
  size(): number {
    return this.watchers.size;
  }
}
