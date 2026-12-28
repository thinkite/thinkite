// A computer for the end-to-end tests: Thinkite's real server with folders of
// its own, reachable on this machine only. And a device that dials it. Not
// used outside tests.

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Endpoint, EndpointAddr, EndpointId } from "@number0/iroh";
import {
  type DaemonFrame,
  decodeWireFrameLength,
  decodeWireFramePayload,
  encodeWireFrame,
  IROH_RPC_ALPN,
  PROTOCOL_VERSION,
  WIRE_FRAME_HEADER_BYTES,
} from "@thinkite/protocol";

/** The server's program, as in development. */
export const SERVER = process.env.THINKITE_SERVER;

interface RemoteStatus {
  publicKey: string;
  ownerID: string | null;
  listening: boolean;
  wasRemoved: boolean;
}

export interface TestComputer {
  publicKey: string;
  /** Puts it into the account of a session, which ends then. */
  signIn(account: {
    userId: string;
    email: string;
    token?: string;
  }): Promise<{ status: number; body: unknown }>;
  /** The remote control switch: PUT and DELETE turn it on and off. */
  remote(method?: "GET" | "PUT" | "DELETE"): Promise<RemoteStatus>;
  /** Where devices reach it, once remote control is on. */
  address(): EndpointAddr;
  /** A command of the program there, such as `login`. */
  run(command: string, serviceUrl: string, ...rest: string[]): ChildProcess;
  /** What clients on that computer ask, below `/api`. */
  ask<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T }>;
  /** A file in the data folder. */
  read(name: string): string;
  /** Writes the user's own settings file there. */
  configure(settings: object): void;
  stop(): Promise<void>;
}

/** It trusts the account service with this key only, and asks the one at
 *  `serviceUrl`. */
export async function startComputer(
  serviceKey: string,
  serviceUrl = "http://127.0.0.1:1",
  name = "Test Mac",
): Promise<TestComputer> {
  if (!SERVER) throw new Error("THINKITE_SERVER not set");
  const home = mkdtempSync(join(tmpdir(), "computer-"));
  const password = randomBytes(16).toString("hex");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    ...Object.fromEntries(
      ["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [
        `XDG_${name}_HOME`,
        join(home, name),
      ]),
    ),
    THINKITE_SERVER_PASSWORD: password,
    THINKITE_ACCOUNT_KEYS: serviceKey,
    THINKITE_ACCOUNT_URL: serviceUrl,
    THINKITE_COMPUTER_NAME: name,
    THINKITE_REMOTE_LOCAL: "1",
    THINKITE_DISABLE_MODELS_FETCH: "1",
    THINKITE_LOG: "warn,thinkite=info",
    NO_COLOR: "1",
  };
  const child = spawn(SERVER, ["serve", "--port", "0"], {
    cwd: home,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  const stop = async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null && child.kill()) await exited;
    rmSync(home, { recursive: true, force: true });
  };
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const hear = (part: Buffer) => {
      said += part;
      const url = said.match(/listening on (http\S+)/)?.[1];
      if (url) resolve(url);
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`the server ended: ${said}`)));
  });
  async function ask<T>(method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: (text ? JSON.parse(text) : undefined) as T,
    };
  }
  const remote = async (method = "GET") => {
    const { status, body } = await ask<RemoteStatus>(
      method,
      "/experimental/remote",
    );
    if (status !== 200) throw new Error(`remote control: ${status}`);
    return body;
  };
  const { publicKey } = await remote();
  return {
    publicKey,
    ask,
    remote,
    signIn: ({ userId, email, token }) =>
      ask("PUT", "/experimental/circle", {
        userID: userId,
        email,
        session: token,
      }),
    address() {
      const port = [
        ...said.matchAll(/can connect sockets=\[0\.0\.0\.0:(\d+)/g),
      ].at(-1)?.[1];
      if (!port) throw new Error("not listening");
      const id = EndpointId.fromBytes(
        Array.from(Buffer.from(publicKey, "base64url")),
      );
      return new EndpointAddr(id, null, [`127.0.0.1:${port}`]);
    },
    configure(settings) {
      const folder = join(home, "CONFIG/thinkite");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "thinkite.json"), JSON.stringify(settings));
    },
    read: (name) => readFileSync(join(home, "DATA/thinkite", name), "utf8"),
    run: (command, serviceUrl, ...rest) =>
      spawn(SERVER, [command, ...rest], {
        cwd: home,
        env: { ...env, THINKITE_ACCOUNT_URL: serviceUrl },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    stop,
  };
}

/** With the key of a computer, it passes for that one. */
export async function makeDevice(secret: Uint8Array = randomBytes(32)) {
  const builder = Endpoint.builder();
  builder.applyMinimal();
  builder.secretKey(Array.from(secret));
  const endpoint = await builder.bind();
  return {
    publicKey: Buffer.from(endpoint.id().toBytes()).toString("base64url"),
    close: () => endpoint.close(),
    /** Says hello with the credential. The reply is `server_info` if the
     *  device is let in, an `error` if not. */
    async hello(to: EndpointAddr, credential: string): Promise<DaemonFrame> {
      const conn = await endpoint.connect(
        to,
        Array.from(Buffer.from(IROH_RPC_ALPN)),
      );
      const { send, recv } = await conn.openBi();
      const frame = JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        credential,
      });
      await send.writeAll(Array.from(encodeWireFrame(frame)));
      const header = await recv.readExact(WIRE_FRAME_HEADER_BYTES);
      const length = decodeWireFrameLength(Uint8Array.from(header));
      const body = Uint8Array.from(await recv.readExact(length));
      return JSON.parse(decodeWireFramePayload(body)) as DaemonFrame;
    },
  };
}
