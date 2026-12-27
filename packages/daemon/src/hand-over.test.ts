import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { handOverIdentity } from "./hand-over.ts";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hand-over-"));
  file = join(home, "data", "thinkite", "remote.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function writeOldKey(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  writeFileSync(join(home, "identity.ed25519"), pem);
  return privateKey.export({ format: "jwk" }).d as string;
}

describe("handOverIdentity", () => {
  it("gives the server the key and the account", () => {
    const key = writeOldKey();
    writeFileSync(
      join(home, "remote-control.json"),
      JSON.stringify({ version: 1, ownerId: "ada" }),
    );
    handOverIdentity(home, file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      key,
      owner: "ada",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves remote control off if it was", () => {
    const key = writeOldKey();
    handOverIdentity(home, file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      key,
      owner: null,
    });
  });

  it("does nothing on a new computer, or a second time", () => {
    handOverIdentity(home, file);
    expect(existsSync(file)).toBe(false);
    writeOldKey();
    handOverIdentity(home, file);
    const first = readFileSync(file, "utf8");
    writeOldKey();
    handOverIdentity(home, file);
    expect(readFileSync(file, "utf8")).toBe(first);
  });
});
