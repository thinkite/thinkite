import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Lets a device into an account without the six digits, by changing the box
// with the key that a computer has: `circle/src/seal.rs` in packages/server
// says how it is sealed. For tests of what comes after that.

/** What a computer remembers of an account in `circle.json`. */
interface Known {
  key: string;
  epoch: number;
  version: number;
  box: string;
}

const NONCE = 12;
const TAG = 16;

const about = (account: string, epoch: number, version: number) =>
  Buffer.concat(
    ["thinkite box 1", account, BigInt(epoch), BigInt(version)].flatMap(
      (field) => {
        const size = Buffer.alloc(8);
        const bytes =
          typeof field === "string" ? Buffer.from(field) : Buffer.alloc(8);
        if (typeof field === "bigint") bytes.writeBigUInt64BE(field);
        size.writeBigUInt64BE(BigInt(bytes.length));
        return [size, bytes];
      },
    ),
  );

/** The next version of the box, which has these devices as well. */
export function letIn(
  circleJson: string,
  account: string,
  ...devices: string[]
): { epoch: number; version: number; box: string } {
  const known = JSON.parse(circleJson).known[account] as Known;
  const { epoch, version } = known;
  const key = Buffer.from(known.key, "base64url");
  const sealed = Buffer.from(known.box, "base64url");
  const old = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, NONCE));
  old.setAAD(about(account, epoch, version));
  old.setAuthTag(sealed.subarray(-TAG));
  const secrets = JSON.parse(
    Buffer.concat([
      old.update(sealed.subarray(NONCE, -TAG)),
      old.final(),
    ]).toString(),
  );
  for (const publicKey of devices)
    secrets.members.push({
      publicKey,
      address: randomBytes(32).toString("base64url"),
      name: "Phone",
      kind: "phone",
    });
  const nonce = randomBytes(NONCE);
  const next = createCipheriv("aes-256-gcm", key, nonce);
  next.setAAD(about(account, epoch, version + 1));
  const text = [next.update(JSON.stringify(secrets)), next.final()];
  const box = Buffer.concat([nonce, ...text, next.getAuthTag()]);
  return { epoch, version: version + 1, box: box.toString("base64url") };
}
