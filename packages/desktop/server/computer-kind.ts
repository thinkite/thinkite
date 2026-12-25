import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ComputerKind } from "@thinkite/protocol";

/** What this Mac is drawn as on the account's other devices. */
export function computerKind(): Promise<ComputerKind> {
  return promisify(execFile)("/usr/sbin/system_profiler", [
    "SPHardwareDataType",
    "-json",
  ]).then(
    ({ stdout }) => kindOfMac(stdout),
    () => "server",
  );
}

/** Reads the marketing name ("MacBook Air"): the model identifier of a
 *  newer Mac ("Mac14,15") no longer says what it is. */
export function kindOfMac(hardware: string): ComputerKind {
  const name = /"machine_name"\s*:\s*"([^"]*)"/.exec(hardware)?.[1] ?? "";
  if (name.startsWith("MacBook")) return "laptop";
  if (name.startsWith("iMac")) return "all-in-one";
  if (name === "Mac mini" || name === "Mac Studio") return "mini";
  if (name === "Mac Pro") return "desktop";
  return "server";
}
