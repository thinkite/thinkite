import { verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computerRegistrationMessage } from "@thinkite/protocol";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { signComputerRegistration } from "./computer-registration.ts";
import { loadOrCreateIdentity, publicKeyFromB64 } from "./identity.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function makeIdentity() {
  const home = mkdtempSync(join(tmpdir(), "registration-test-"));
  homes.push(home);
  return loadOrCreateIdentity(home);
}

describe("signComputerRegistration", () => {
  it("signs the registration message for this account with the host identity", () => {
    const identity = makeIdentity();
    const proof = signComputerRegistration(
      identity,
      "user-1",
      1_900_000_000_999,
    );
    expect(proof.issuedAt).toBe(1_900_000_000);

    const check = (userId: string, publicKey: string) =>
      verify(
        null,
        Buffer.from(
          computerRegistrationMessage({
            userId,
            publicKey,
            issuedAt: proof.issuedAt,
          }),
        ),
        publicKeyFromB64(identity.publicKeyB64),
        Buffer.from(proof.signature, "base64url"),
      );
    expect(check("user-1", identity.publicKeyB64)).toBe(true);
    // Not a proof for another account, or for another computer's key.
    expect(check("user-2", identity.publicKeyB64)).toBe(false);
    expect(check("user-1", makeIdentity().publicKeyB64)).toBe(false);
  });
});
