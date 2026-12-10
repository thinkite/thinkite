// Test stand-ins for the account service and for a signed-in device: a
// throwaway signing key that mints connect credentials, and the RPC
// handshake a device runs to get admitted. Not used outside tests.

import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import type {
  BiStream,
  Connection,
  Endpoint,
  EndpointAddr,
} from "@number0/iroh";
import {
  CONNECT_CREDENTIAL_ALG,
  CONNECT_CREDENTIAL_TYP,
  type ConnectCredentialClaims,
  type DaemonFrame,
  decodeWireFrameLength,
  decodeWireFramePayload,
  encodeWireFrame,
  IROH_RPC_ALPN,
  PROTOCOL_VERSION,
  WIRE_FRAME_HEADER_BYTES,
} from "@thinkite/protocol";

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export interface TestAccountService {
  /** What a host is configured to trust. */
  publicKey: KeyObject;
  /**
   * Sign a credential. `iat` defaults to now and `exp` to ten minutes on;
   * `header` and extra claims can be overridden to build malformed ones.
   */
  mint(
    claims: Pick<ConnectCredentialClaims, "sub" | "client" | "host"> &
      Partial<ConnectCredentialClaims>,
    header?: Record<string, unknown>,
  ): string;
}

export function makeAccountService(): TestAccountService {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    publicKey,
    mint(claims, header) {
      const now = Math.floor(Date.now() / 1000);
      const signed = `${b64(
        header ?? { alg: CONNECT_CREDENTIAL_ALG, typ: CONNECT_CREDENTIAL_TYP },
      )}.${b64({ iat: now, exp: now + 600, ...claims })}`;
      const signature = sign(null, Buffer.from(signed), privateKey);
      return `${signed}.${signature.toString("base64url")}`;
    },
  };
}

export function sendFrame(
  bi: BiStream,
  frame: Record<string, unknown>,
): Promise<void> {
  return bi.send.writeAll(Array.from(encodeWireFrame(JSON.stringify(frame))));
}

export async function readFrame(bi: BiStream): Promise<DaemonFrame> {
  const header = await bi.recv.readExact(WIRE_FRAME_HEADER_BYTES);
  const length = decodeWireFrameLength(Uint8Array.from(header));
  const body = await bi.recv.readExact(length);
  return JSON.parse(
    decodeWireFramePayload(Uint8Array.from(body)),
  ) as DaemonFrame;
}

/** Dial the RPC ALPN, send `hello` with the credential, return the reply:
 *  `server_info` when admitted, an `error` frame when refused. */
export async function hello(
  ep: Endpoint,
  addr: EndpointAddr,
  credential: string | undefined,
): Promise<{ conn: Connection; bi: BiStream; reply: DaemonFrame }> {
  const conn = await ep.connect(addr, Array.from(Buffer.from(IROH_RPC_ALPN)));
  const bi = await conn.openBi();
  await sendFrame(bi, {
    type: "hello",
    protocolVersion: PROTOCOL_VERSION,
    ...(credential === undefined ? {} : { credential }),
  });
  return { conn, bi, reply: await readFrame(bi) };
}
