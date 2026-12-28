/**
 * Start Thinkite's server. All it takes is `thinkite start`, with the program
 * that comes with the app: the command makes sure that the user's one server
 * runs and is at least as new as that program. It leaves a newer one alone,
 * and an older one hands over, its unfinished work included. So there is no
 * installation to look for. `isUpToDate` only saves the command, which waits
 * for the user's shell, when it would change nothing.
 *
 * The server outlives this process. It runs in the environment of the user's
 * shell (`-i -l -c`, then `-l -c`): an app opened from the Dock sees none of
 * what `~/.zshrc` adds to PATH, and the agent's shell tools need that.
 */

import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { isNewer, type ServerConnection } from "./registry.ts";

/** The running server; it is started first if there is none. */
export type ResolveServer = () => Promise<ServerConnection>;

// A heavy ~/.zshrc measured 2–4 s on an idle Mac, and more while the app
// itself is starting; past the interactive budget the login-only fallback
// misses whatever .zshrc adds to PATH.
const SHELL_TIMEOUT_MS = { interactive: 10_000, login: 3_000 };
const ENV_MARKER = "__THINKITE_ENV__";

/** Run `command` under the user's shell and return its stdout, or null. */
function runInShell(
  shell: string,
  args: readonly string[],
  command: string,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(shell, [...args, command], {
      stdio: ["ignore", "pipe", "ignore"],
      cwd: homedir(),
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    // Give up at the deadline itself: something the rc started in the
    // background can keep the pipe, and so "close", open long after.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(chunks).toString("utf8") : null);
    });
  });
}

/** The user's shell environment, read once; the process's own when it
 *  can't be read (and then read again next time). */
let cachedShellEnv: Promise<NodeJS.ProcessEnv | null> | null = null;
async function shellEnvironment(): Promise<NodeJS.ProcessEnv> {
  cachedShellEnv ??= readShellEnvironment();
  const env = await cachedShellEnv;
  if (env === null) cachedShellEnv = null;
  return { ...(env ?? process.env) };
}

async function readShellEnvironment(): Promise<NodeJS.ProcessEnv | null> {
  const shell = process.env.SHELL || "/bin/zsh";
  // The marker skips whatever an interactive rc prints first.
  const command = `printf '%s' '${ENV_MARKER}'; command env -0`;
  for (const [args, timeout] of [
    [["-i", "-l", "-c"], SHELL_TIMEOUT_MS.interactive],
    [["-l", "-c"], SHELL_TIMEOUT_MS.login],
  ] as const) {
    const out = await runInShell(shell, args, command, timeout);
    const start = out?.indexOf(ENV_MARKER) ?? -1;
    if (out == null || start < 0) continue;
    const env: NodeJS.ProcessEnv = {};
    for (const entry of out.slice(start + ENV_MARKER.length).split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    if (env.PATH) return env;
  }
  return null;
}

/** The user's shell environment with this process's XDG dirs. */
async function serviceEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = await shellEnvironment();
  // This process's own XDG dirs win (an isolated test run sets them); the
  // registry has to be where this process reads it either way. `env` is laid
  // over this process's environment, so a key left out is inherited.
  for (const key of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (process.env.XDG_STATE_HOME === undefined) delete env.XDG_STATE_HOME;
  return env;
}

/** `program start`, one at a time: whoever asks meanwhile shares it. */
export function createServerStarter(program: string | undefined) {
  let inflight: Promise<void> | null = null;
  async function start(): Promise<void> {
    if (!program) throw new Error("THINKITE_SERVER does not name the server");
    try {
      await promisify(execFile)(program, ["start"], {
        cwd: homedir(),
        env: await serviceEnvironment(),
      });
    } catch (error) {
      const said = (error as { stderr?: string }).stderr?.trim();
      throw new Error(said || String(error), { cause: error });
    }
  }
  return (): Promise<void> => {
    inflight ??= start().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

/**
 * Whether a server of version `running` is at least as new as `program`, so
 * that `start` would leave it alone. False when the program can't say:
 * `start` then tells what is wrong with it.
 */
export async function isUpToDate(
  running: string,
  program: string | undefined,
): Promise<boolean> {
  if (!program) return false;
  try {
    // "thinkite 0.1.0"
    const { stdout } = await promisify(execFile)(program, ["--version"], {
      timeout: 3_000,
    });
    const version = stdout.trim().split(" ").at(-1);
    return !!version && !isNewer(version, running);
  } catch {
    return false;
  }
}

/** `program stop`: ends the user's server, whoever started it. */
export async function stopServer(program: string | undefined): Promise<void> {
  if (!program) return;
  await promisify(execFile)(program, ["stop"], { timeout: 10_000 });
}
