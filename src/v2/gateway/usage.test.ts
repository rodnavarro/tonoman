// The tokens of a call are read from the answer as it goes by. The reader sees a copy of each chunk. It never delays the
// stream, never changes a byte, and a corrupt frame only stops the reading: the bytes are the same.
import { describe, it, expect } from "vitest";
import { crc32 } from "node:zlib";
import { UsageTap } from "./usage";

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

const start = (u: Record<string, number>) => ({ type: "message_start", message: { id: "m", usage: u } });
const delta = (output_tokens: number) => ({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens } });
const stream = (...frames: Buffer[]) => Buffer.concat(frames);
/** Feeds a buffer in pieces of `n` bytes, as a network would. */
function feed(tap: UsageTap, buf: Buffer, n: number) {
  for (let i = 0; i < buf.length; i += n) tap.push(buf.subarray(i, i + n));
  return tap.result();
}

describe("Bedrock event stream", () => {
  const body = stream(
    chunk({ type: "message_start", message: { id: "m", usage: { input_tokens: 120, cache_read_input_tokens: 30, cache_creation_input_tokens: 10, output_tokens: 1 } } }),
    chunk({ type: "content_block_delta", delta: { text: "hi" } }),
    chunk(delta(55)),
  );
  it("reads input, cache and output tokens from message_start and message_delta, in any chunking", () => {
    for (const n of [1, 7, 64, body.length]) {
      expect(feed(new UsageTap("eventstream"), body, n), `n=${n}`).toEqual({ inputTokens: 120, outputTokens: 55, cacheReadTokens: 30, cacheWriteTokens: 10 });
    }
  });
  it("prefers the invocation metrics of the last chunk when they are there", () => {
    const withMetrics = stream(chunk(start({ input_tokens: 1, output_tokens: 1 })), chunk({ ...delta(2), "amazon-bedrock-invocationMetrics": { inputTokenCount: 200, outputTokenCount: 77 } }));
    expect(feed(new UsageTap("eventstream"), withMetrics, 5)).toMatchObject({ inputTokens: 200, outputTokens: 77 });
  });
  it("a stream with no usage gives undefined", () => {
    expect(feed(new UsageTap("eventstream"), stream(chunk({ type: "ping" })), 9)).toBeUndefined();
  });
  it("a corrupt frame stops the reading and keeps what was read before it", () => {
    const bad = Buffer.from(chunk(delta(9)));
    bad[bad.length - 1] ^= 0xff; // the message CRC is wrong
    const tap = new UsageTap("eventstream");
    expect(feed(tap, stream(chunk(start({ input_tokens: 5, output_tokens: 1 })), bad, chunk(delta(99))), 11)).toMatchObject({ inputTokens: 5 });
    expect(tap.broken).toBe(true);
  });
  it("garbage, a huge length, and a half frame never throw", () => {
    for (const junk of [Buffer.from("not an event stream at all, just text"), Buffer.alloc(40, 0xff), chunk(delta(1)).subarray(0, 10)]) {
      const tap = new UsageTap("eventstream");
      expect(() => feed(tap, junk, 3)).not.toThrow();
    }
  });
  it("holds only a part of a frame in memory, never the whole stream", () => {
    const tap = new UsageTap("eventstream");
    const one = chunk({ type: "content_block_delta", delta: { text: "x".repeat(2000) } });
    for (let i = 0; i < 2000; i++) tap.push(one); // 4 MB in all
    expect(tap.bufferedBytes()).toBeLessThan(one.length + 1);
  });
});

describe("Anthropic SSE", () => {
  const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const text = sse("message_start", start({ input_tokens: 10, output_tokens: 1 })) + sse("content_block_delta", { type: "content_block_delta" }) + sse("message_delta", delta(40)) + sse("message_stop", { type: "message_stop" });
  it("reads message_start and message_delta, in any chunking, with a line cut in two", () => {
    for (const n of [1, 5, 33, text.length]) expect(feed(new UsageTap("sse"), Buffer.from(text), n), `n=${n}`).toEqual({ inputTokens: 10, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
  it("ignores a line that is not JSON", () => {
    expect(feed(new UsageTap("sse"), Buffer.from("data: {broken\n\n" + sse("message_delta", delta(3))), 4)).toMatchObject({ outputTokens: 3 });
  });
});

describe("a JSON answer (no stream)", () => {
  it("reads usage of a Messages answer, and of a Bedrock answer", () => {
    const a = Buffer.from(JSON.stringify({ id: "m", usage: { input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 2 } }));
    expect(feed(new UsageTap("json"), a, 6)).toEqual({ inputTokens: 7, outputTokens: 8, cacheReadTokens: 2, cacheWriteTokens: 0 });
  });
  it("an answer that is not JSON, or has no usage, gives undefined; a huge one is not kept", () => {
    expect(feed(new UsageTap("json"), Buffer.from("<html>"), 2)).toBeUndefined();
    const tap = new UsageTap("json");
    for (let i = 0; i < 10; i++) tap.push(Buffer.alloc(1024 * 1024, 0x61));
    expect(tap.bufferedBytes()).toBeLessThanOrEqual(2 * 1024 * 1024 + 1024 * 1024);
    expect(tap.result()).toBeUndefined();
  });
});
