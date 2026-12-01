// TEST ONLY. NEVER RUN ON A SHARED NETWORK.
// A fake of an OpenAI-compatible transcription server (faster-whisper, LiteLLM whisper-1), for the v2 recap
// proof (#392). No dependencies: `node whisper-fake.mjs`. Env: PORT (default 8181), HOST (default 127.0.0.1: this machine only; for a stack, the gateway address of the stack's network, or a container in that network with the port unpublished; never 0.0.0.0 on a machine with a LAN).
//   POST /v1/audio/transcriptions (multipart: file, model, response_format, prompt?) -> {text, language, duration, segments}
//   GET  /v1/models                                                                -> {data: [{id: "whisper-1"}]}
// It never reads the audio. The text is fixed, so the recap can be checked.
import * as http from "node:http";

const PORT = Number(process.env.PORT ?? 8181);
const HOST = process.env.HOST || "127.0.0.1"; // a blank HOST (an empty line in a compose file) is the default too, never every interface
export const TRANSCRIPT = "Fake transcript. Ana: the weekly sync starts now. Rod: we will ship the Plaud recap on version two this week. Ana: agreed, Rod owns the follow up.";

http
  .createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    for await (const _ of req) void _; // drain the upload
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && p.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "whisper-1" }] }));
    if (req.method === "POST" && p.endsWith("/audio/transcriptions")) {
      return res.end(JSON.stringify({ text: TRANSCRIPT, language: "en", duration: 2, segments: [{ id: 0, start: 0, end: 2, text: TRANSCRIPT }] }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  })
  .listen(PORT, HOST, () => process.stderr.write(`whisper-fake: listening on ${HOST}:${PORT}\n`));
