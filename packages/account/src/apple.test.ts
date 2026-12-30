import { generateKeyPairSync, verify } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { appleSecret } from "./apple.ts";

it("signs the client secret as Apple reads it", () => {
  const { privateKey, publicKey: key } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const signingKey = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const [head, claims, signature] = appleSecret({
    clientId: "dev.example",
    team: "TEAM",
    keyId: "KEY",
    signingKey,
  }).split(".") as [string, string, string];
  const read = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString());
  expect(read(head)).toEqual({ alg: "ES256", kid: "KEY" });
  const { iat, exp, ...rest } = read(claims);
  expect(rest).toEqual({
    iss: "TEAM",
    aud: "https://appleid.apple.com",
    sub: "dev.example",
  });
  // The most that Apple takes.
  expect(exp - iat).toBeLessThan(15_777_000);
  const text = Buffer.from(`${head}.${claims}`);
  const bytes = Buffer.from(signature, "base64url");
  expect(
    verify("sha256", text, { key, dsaEncoding: "ieee-p1363" }, bytes),
  ).toBe(true);
});
