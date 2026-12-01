// TEST SUPPORT: a self-signed certificate for one DNS name, made with `node:crypto` only (no openssl, no file, no key kept in the repository). Used by the tests of TLS through the pinned
// connection of an MCP server (mcppin.https.test.ts): the certificate is checked against a NAME, so a test needs a certificate for that name.
import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

const len = (n: number): Buffer => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
const oid = (bytes: number[]) => tlv(0x06, Buffer.from(bytes));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
const time = (d: Date) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z", "ascii")); // UTCTime YYMMDDHHMMSSZ
const ECDSA_SHA256 = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
const pem = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

export function selfSignedCert(dnsName: string): { cert: string; key: string } {
  const { publicKey, privateKey }: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const name = seq(set(seq(oid([0x55, 0x04, 0x03]), utf8(dnsName))));
  const san = seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x82, Buffer.from(dnsName, "ascii")))));
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version 3
    tlv(0x02, Buffer.from([1])), // serial
    ECDSA_SHA256,
    name, // issuer: itself
    seq(time(new Date(now - 3600_000)), time(new Date(now + 86400_000 * 30))),
    name, // subject
    Buffer.from(publicKey.export({ type: "spki", format: "der" })),
    tlv(0xa3, seq(san)), // extensions
  );
  const signature = sign("sha256", tbs, { key: createPrivateKey(privateKey.export({ type: "pkcs8", format: "pem" })), dsaEncoding: "der" });
  const cert = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return { cert: pem("CERTIFICATE", cert), key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
