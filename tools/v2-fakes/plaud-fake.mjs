// TEST ONLY. NEVER RUN ON A SHARED NETWORK: the control routes below have no authentication.
// A fake of the Plaud third-party API, for the v2 recap proof (#392). No dependencies: `node plaud-fake.mjs`.
// Env: PORT (default 8400), HOST (default 127.0.0.1; set 0.0.0.0 only inside the stack's own network), PUBLIC_URL (the address the worker uses, default http://localhost:<PORT>; it is put in the audio link).
//
// What the worker calls (src/worker/plaudapi.ts):
//   GET /open/third-party/files/?page=1&page_size=N  -> {data: [{id, name, start_at, duration}]}
//   GET /open/third-party/files/<id>                 -> {id, name, start_at, duration, presigned_url}
//   GET /audio/<id>.wav                              -> a 2-second tone (valid WAV, so ffmpeg can read it)
// Any bearer token is accepted. Control (for a test):
//   POST /__add      {id?, name?}   adds a recording that started just now
//   POST /__expire   {expired: bool} answers the API's "token expired" error (HTTP 200, status -419) while true
//   GET  /__state                   what it holds
import * as http from "node:http";

const PORT = Number(process.env.PORT ?? 8400);
const HOST = process.env.HOST ?? "127.0.0.1";
const PUBLIC = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");
const files = [{ id: "fake-rec-1", name: "Weekly sync (fake)", start_at: new Date(Date.now() - 2 * 60_000).toISOString().replace("Z", ""), duration: 31_000 }];
let expired = false;

/** A 2-second 440 Hz tone, 16 kHz mono PCM, as a WAV. */
function wav() {
  const rate = 16000, n = rate * 2, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const clip = wav();

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type });
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
/** The JSON body, or `null` when it is not JSON. */
const readJson = async (req) => {
  let s = "";
  for await (const c of req) s += c;
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return null;
  }
};

http
  .createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", PUBLIC);
    const p = u.pathname;
    if (req.method === "POST" && p === "/__add") {
      const b = await readJson(req);
      if (!b) return send(res, 400, { error: "bad json" });
      files.unshift({ id: b.id ?? `fake-rec-${files.length + 1}`, name: b.name ?? "Another meeting (fake)", start_at: new Date().toISOString().replace("Z", ""), duration: 31_000 });
      return send(res, 200, { files: files.length });
    }
    if (req.method === "POST" && p === "/__expire") {
      const b = await readJson(req);
      if (!b) return send(res, 400, { error: "bad json" });
      expired = b.expired !== false;
      return send(res, 200, { expired });
    }
    if (p === "/__state") return send(res, 200, { expired, files });
    if (p.startsWith("/audio/")) return send(res, 200, clip, "audio/wav");
    if (!p.startsWith("/open/third-party/files")) return send(res, 404, { error: "not found" });
    if (expired) return send(res, 200, { status: -419, msg: "workspace token expired" });
    const one = /^\/open\/third-party\/files\/([^/]+)$/.exec(p);
    if (one) {
      const f = files.find((x) => x.id === decodeURIComponent(one[1]));
      return f ? send(res, 200, { ...f, presigned_url: `${PUBLIC}/audio/${encodeURIComponent(f.id)}.wav` }) : send(res, 404, { error: "no such file" });
    }
    return send(res, 200, { data: files });
  })
  .listen(PORT, HOST, () => process.stderr.write(`plaud-fake: listening on ${HOST}:${PORT}, public ${PUBLIC}\n`));
