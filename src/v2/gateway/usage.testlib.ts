// Helpers of the tests: the bytes of a Bedrock event stream.
import { crc32 } from "node:zlib";

/** One AWS event stream message (what Bedrock sends): prelude, one header, payload, CRCs. */
export function frame(payload: Buffer | string, headerName = ":event-type", headerValue = "chunk"): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const name = Buffer.from(headerName);
  const val = Buffer.from(headerValue);
  const headers = Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), Buffer.from([val.length >> 8, val.length & 255]), val]);
  const total = 12 + headers.length + body.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const head = Buffer.concat([prelude, preludeCrc, headers, body]);
  const msgCrc = Buffer.alloc(4);
  msgCrc.writeUInt32BE(crc32(head));
  return Buffer.concat([head, msgCrc]);
}
/** A Bedrock chunk: the JSON of an Anthropic event, base64, inside {"bytes": ...}. */
export const chunk = (event: unknown) => frame(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }));
