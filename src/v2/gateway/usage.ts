// Reads the token usage of a model call from its answer while the answer goes by (docs/v2/contract.md, "Usage of a call").
//
// The gateway gives each chunk to the tap AFTER it has been written on, as a copy to read. The tap never delays the stream and never
// changes a byte. A frame it cannot read stops the reading and keeps what it had read before: the call still goes through.
//   - "eventstream": Bedrock `invoke-with-response-stream`. AWS event stream messages. Each has a JSON payload `{"bytes": "<base64>"}`,
//     and the bytes are an Anthropic event. The last one may carry `amazon-bedrock-invocationMetrics`.
//   - "sse": the Anthropic Messages API with `stream: true`.
//   - "json": an answer that is not a stream.
// Only a part of one frame (or a line) is kept in memory, never the whole stream.
import { crc32 } from "node:zlib";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}
export type TapMode = "eventstream" | "sse" | "json";

/** A frame or a line longer than this is not read: the reading stops. */
const MAX_FRAME = 1024 * 1024;
/** A JSON answer is read whole only up to this size. */
const MAX_JSON = 2 * 1024 * 1024;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

export class UsageTap {
  /** True when a frame could not be read. What was read before it is kept. */
  broken = false;
  private buf: Buffer = Buffer.alloc(0);
  private text = "";
  private json: Buffer[] = [];
  private jsonSize = 0;
  private seen = false;
  private input = 0;
  private output = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private metrics?: { input?: number; output?: number };

  constructor(private readonly mode: TapMode) {}

  /** Gives the tap one chunk. It never throws. */
  push(chunk: Buffer): void {
    if (this.broken) return;
    try {
      if (this.mode === "eventstream") this.frames(chunk);
      else if (this.mode === "sse") this.lines(chunk);
      else this.whole(chunk);
    } catch {
      this.broken = true;
    }
  }

  /** The usage that was read, or undefined when the answer had none. */
  result(): Usage | undefined {
    try {
      if (this.mode === "json" && !this.broken && this.jsonSize <= MAX_JSON) this.event(JSON.parse(Buffer.concat(this.json).toString("utf8")));
    } catch {
      /* not JSON */
    }
    if (!this.seen && !this.metrics) return undefined;
    return {
      inputTokens: this.metrics?.input ?? this.input,
      outputTokens: this.metrics?.output ?? this.output,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
    };
  }

  bufferedBytes(): number {
    return this.buf.length + this.text.length + this.jsonSize;
  }

  private whole(c: Buffer): void {
    if (this.jsonSize > MAX_JSON) return;
    this.json.push(c);
    this.jsonSize += c.length;
    if (this.jsonSize > MAX_JSON) this.json = []; // too big: not kept
  }

  private frames(c: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, c]) : c;
    for (;;) {
      const b = this.buf;
      if (b.length < 12) return;
      const total = b.readUInt32BE(0);
      const headers = b.readUInt32BE(4);
      if (total < 16 || total > MAX_FRAME || headers > total - 16) return void this.stop();
      if (crc32(b.subarray(0, 8)) !== b.readUInt32BE(8)) return void this.stop();
      if (b.length < total) return;
      if (crc32(b.subarray(0, total - 4)) !== b.readUInt32BE(total - 4)) return void this.stop();
      this.payload(b.subarray(12 + headers, total - 4));
      this.buf = b.subarray(total);
    }
  }

  private stop(): void {
    this.broken = true;
    this.buf = Buffer.alloc(0);
  }

  private payload(p: Buffer): void {
    const outer = JSON.parse(p.toString("utf8")) as { bytes?: string };
    if (typeof outer.bytes === "string") this.event(JSON.parse(Buffer.from(outer.bytes, "base64").toString("utf8")));
    else this.event(outer); // the Converse stream: the event is the payload
  }

  private lines(c: Buffer): void {
    this.text += c.toString("utf8");
    let i: number;
    while ((i = this.text.indexOf("\n")) >= 0) {
      const line = this.text.slice(0, i).trimEnd();
      this.text = this.text.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      try {
        this.event(JSON.parse(line.slice(5).trim()));
      } catch {
        /* a line that is not JSON */
      }
    }
    if (this.text.length > MAX_FRAME) this.broken = true;
  }

  private event(e: unknown): void {
    if (!e || typeof e !== "object") return;
    const ev = e as { type?: string; message?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown>; metadata?: { usage?: Record<string, unknown> } } & Record<string, unknown>;
    const m = ev["amazon-bedrock-invocationMetrics"] as { inputTokenCount?: unknown; outputTokenCount?: unknown } | undefined;
    if (m && typeof m === "object") this.metrics = { input: num(m.inputTokenCount), output: num(m.outputTokenCount) };
    const u = ev.type === "message_start" ? ev.message?.usage : (ev.usage ?? ev.metadata?.usage);
    if (!u || typeof u !== "object") return;
    // The Messages API says `input_tokens`; the Converse API says `inputTokens`.
    const take = (k: string, alt: string): number | undefined => num(u[k]) ?? num(u[alt]);
    const input = take("input_tokens", "inputTokens");
    const output = take("output_tokens", "outputTokens");
    if (input === undefined && output === undefined) return;
    this.seen = true;
    if (input !== undefined && (input > 0 || ev.type === "message_start")) this.input = input;
    if (output !== undefined) this.output = output;
    const cr = take("cache_read_input_tokens", "cacheReadInputTokens");
    const cw = take("cache_creation_input_tokens", "cacheWriteInputTokens");
    if (cr !== undefined) this.cacheRead = cr;
    if (cw !== undefined) this.cacheWrite = cw;
  }
}
