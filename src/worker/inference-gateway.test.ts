// A provider whose url is `gateway:<name>` goes through the runtime's gateway (docs/v2/contract.md, "Model servers through the gateway"): the address is the gateway's route for that upstream,
// and the credential is the gateway token of the work item that is running. No key is held by the worker.
import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { transcribeWith, chatWith, type Provider } from "./inference";
import { withGateway, currentGateway } from "./gatewayctx";

let server: http.Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function gateway() {
  const seen: { method?: string; url?: string; token?: string; auth?: string }[] = [];
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, token: String(req.headers["x-tonoman-gateway-token"]), auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url?.endsWith("/chat/completions") ? { choices: [{ message: { content: "summary" } }] } : { text: "hello from the meeting" }));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}
const provider = (over: Partial<Provider> = {}): Provider => ({ name: "whisper", baseUrl: "gateway:whisper", model: "whisper-1", ...over });
async function audio() {
  const f = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "gw-")), "a.flac");
  await fs.writeFile(f, Buffer.from([1, 2, 3]));
  return f;
}

describe("gatewayctx", () => {
  it("is the gateway of the work item that is running, and nothing outside it", async () => {
    expect(currentGateway()).toBeUndefined();
    await withGateway({ api: "http://api", token: "w1.sig" }, async () => {
      expect(currentGateway()).toEqual({ api: "http://api", token: "w1.sig" });
    });
    await withGateway(undefined, async () => expect(currentGateway()).toBeUndefined());
    expect(currentGateway()).toBeUndefined();
  });
});

describe("a gateway provider", () => {
  it("transcription: the call goes to /v1/llm/openai/<name>/audio/transcriptions of the runtime, with the work item's gateway token and no Authorization header", async () => {
    const g = await gateway();
    const out = await withGateway({ api: g.api + "/", token: "w1.sig" }, async () => transcribeWith([provider()], await audio(), ""));
    expect(out.value).toBe("hello from the meeting");
    expect(g.seen).toEqual([{ method: "POST", url: "/v1/llm/openai/whisper/audio/transcriptions", token: "w1.sig", auth: undefined }]);
  });
  it("chat: the same, to /chat/completions", async () => {
    const g = await gateway();
    const out = await withGateway({ api: g.api, token: "w2.sig" }, () => chatWith([provider({ baseUrl: "gateway:summarizer", model: "m" })], { messages: [] }));
    expect(out.value).toBe("summary");
    expect(g.seen[0]).toMatchObject({ url: "/v1/llm/openai/summarizer/chat/completions", token: "w2.sig", auth: undefined });
  });
  it("outside a work item there is no gateway: the provider fails in plain words, nothing is sent, and the next provider is tried", async () => {
    const g = await gateway();
    const plain = provider({ name: "plain", baseUrl: g.api + "/v1" });
    const r = await transcribeWith([provider(), plain], await audio(), "");
    expect(r.value).toBe("hello from the meeting");
    expect(g.seen.map((s) => s.url)).toEqual(["/v1/audio/transcriptions"]); // only the plain one
    await expect(transcribeWith([provider()], await audio(), "")).rejects.toThrow(/gateway/i);
  });
  it("an ordinary provider is as before: its key, no gateway header", async () => {
    const g = await gateway();
    await withGateway({ api: "http://elsewhere.invalid", token: "w1.sig" }, async () => transcribeWith([{ name: "groq", baseUrl: g.api + "/v1", model: "m", apiKey: "k1" }], await audio(), ""));
    expect(g.seen[0]).toMatchObject({ url: "/v1/audio/transcriptions", auth: "Bearer k1", token: "undefined" });
  });
  it("a name that is not a plain upstream name is refused before anything is sent (no path, no host)", async () => {
    const g = await gateway();
    for (const bad of ["gateway:", "gateway:a/b", "gateway:../x", "gateway:a b", "gateway:http://evil.test"]) {
      await expect(withGateway({ api: g.api, token: "t" }, async () => transcribeWith([provider({ baseUrl: bad })], await audio(), "")), bad).rejects.toThrow();
    }
    expect(g.seen).toEqual([]);
  });
});
