// Seals a secret for the `sealed_credential` table: AES-256-GCM with a key from the environment
// (TONOMAN_SEAL_KEY, 32 bytes as 64 hex characters). The table never holds a secret in clear text.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function keyOf(hex: string | undefined): Buffer {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("TONOMAN_SEAL_KEY must be 64 hex characters (32 bytes)");
  return Buffer.from(hex, "hex");
}

/** iv (12) + tag (16) + cipher text. */
export function seal(secret: string, keyHex: string | undefined): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(keyHex), iv);
  const body = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function unseal(sealed: Buffer, keyHex: string | undefined): string {
  const d = createDecipheriv("aes-256-gcm", keyOf(keyHex), sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]).toString("utf8");
}
