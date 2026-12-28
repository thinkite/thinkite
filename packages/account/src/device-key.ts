import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import { COMPUTER_REGISTRATION_MAX_AGE_SECONDS } from "@thinkite/protocol";
import type { HonoRequest } from "hono";

/** A computer in an account has no session: it signs its requests with the key
 *  that it is listed with, as `authorization: Thinkite …`. */
const SCHEME = "Thinkite";

/** The exact bytes a computer signs with every request. Must match
 *  `remote/service.rs` in packages/server. */
export const requestMessage = (request: {
  method: string;
  path: string;
  body: string;
  publicKey: string;
  issuedAt: number;
}) =>
  [
    "thinkite-request-v1",
    request.method,
    request.path,
    createHash("sha256").update(request.body).digest("base64url"),
    request.publicKey,
    String(request.issuedAt),
  ].join("\n");

/** A base64url-encoded raw 32-byte key, in its one canonical spelling. */
export function isPublicKey(value: string): boolean {
  const raw = Buffer.from(value, "base64url");
  return raw.length === 32 && raw.toString("base64url") === value;
}

export function provesPossession(
  message: string,
  proof: { publicKey: string; issuedAt: number; signature: string },
  nowMs: number,
): boolean {
  const age = Math.abs(nowMs / 1000 - proof.issuedAt);
  if (!(age <= COMPUTER_REGISTRATION_MAX_AGE_SECONDS)) return false;
  try {
    const key: KeyObject = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: proof.publicKey },
      format: "jwk",
    });
    return verify(
      null,
      Buffer.from(message),
      key,
      Buffer.from(proof.signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export const isSigned = (req: HonoRequest) =>
  req.header("authorization")?.startsWith(`${SCHEME} `) ?? false;

/** The computer that signed a request. */
export async function signedBy(
  req: HonoRequest,
  nowMs: number,
): Promise<string | null> {
  const given = req.header("authorization")?.slice(SCHEME.length + 1) ?? "";
  const [publicKey = "", issued, signature = ""] = given.split(".");
  const url = new URL(req.url);
  const proof = { publicKey, issuedAt: Number(issued), signature };
  const message = requestMessage({
    ...proof,
    method: req.method,
    path: url.pathname + url.search,
    body: await req.text(),
  });
  const isGenuine =
    isPublicKey(publicKey) &&
    Number.isSafeInteger(proof.issuedAt) &&
    provesPossession(message, proof, nowMs);
  return isGenuine ? publicKey : null;
}
