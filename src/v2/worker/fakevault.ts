// TEST SUPPORT: a fake of the vault routes of Tonoman Cloud's API that a turn token reaches (the hub's V4 shapes): the vault list, the files list, one file,
// and the commit. Used by the tests of the vault store and of the refresh job.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeVault {
  url: string;
  /** The files, by path. A commit changes them. */
  files: Record<string, { text: string; revision: string; base64?: string }>;
  /** The vaults this fake lists (`GET /v1/turn/vaults`). */
  vaults: { id: string; name: string; mode: string; state: string }[];
  seen: { method: string; url: string; auth: string; body: string }[];
  /** The revision of the vault (a commit changes it). */
  head: string;
  /** When set, the commit answers this instead of taking the files. */
  commitAnswer: { status: number; body: unknown } | null;
  /** When set, the NEXT commit answers this (and the fake goes back to taking files). */
  commitAnswerOnce: { status: number; body: unknown } | null;
  /** When true, a commit that does not match the vault is refused as Cloud refuses it: `409 revision_changed` when a file has a `basedOn` that is not its revision now, or has none and the file is there. */
  strict: boolean;
  commits: { message?: string; files: { path: string; text?: string; base64?: string; basedOn?: string }[] }[];
  close(): Promise<void>;
}

export async function startFakeVault(vaultId = "v1"): Promise<FakeVault> {
  const f: FakeVault = {
    url: "",
    files: {},
    vaults: [{ id: vaultId, name: "Team vault", mode: "write", state: "active" }],
    seen: [],
    head: "h0",
    commitAnswer: null,
    commitAnswerOnce: null,
    strict: false,
    commits: [],
    close: async () => {},
  };
  const base = `/v1/turn/vaults/${vaultId}`;
  const server: Server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      f.seen.push({ method: req.method ?? "", url: req.url ?? "", auth: String(req.headers.authorization), body: b });
      const send = (status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
      const u = req.url ?? "";
      if (req.method === "GET" && u === "/v1/turn/vaults") return send(200, { vaults: f.vaults });
      if (req.method === "GET" && u === `${base}/files`) return send(200, { revision: f.head, files: Object.entries(f.files).map(([p, x]) => ({ path: p, size: x.text.length, revision: x.revision })) });
      const m = new RegExp(`^${base}/files/(.+)$`).exec(u);
      if (req.method === "GET" && m) {
        const p = m[1].split("/").map(decodeURIComponent).join("/");
        const x = f.files[p];
        return x ? send(200, { path: p, size: x.text.length, base64: x.base64 ?? Buffer.from(x.text).toString("base64"), revision: x.revision }) : send(404, { error: "not_found" });
      }
      if (req.method === "POST" && u === `${base}/commit`) {
        if (f.commitAnswerOnce) {
          const a = f.commitAnswerOnce;
          f.commitAnswerOnce = null;
          return send(a.status, a.body);
        }
        if (f.commitAnswer) return send(f.commitAnswer.status, f.commitAnswer.body);
        const body = JSON.parse(b) as FakeVault["commits"][number];
        if (f.strict && body.files.some((x) => (x.basedOn !== undefined ? x.basedOn !== f.files[x.path]?.revision : f.files[x.path] !== undefined))) return send(409, { error: "revision_changed" });
        f.commits.push(body);
        f.head = `h${f.commits.length}`;
        for (const x of body.files) f.files[x.path] = x.base64 !== undefined ? { text: Buffer.from(x.base64, "base64").toString("latin1"), base64: x.base64, revision: `c${f.commits.length}` } : { text: x.text ?? "", revision: `c${f.commits.length}` };
        return send(200, { revision: f.head, files: body.files.map((x) => ({ path: x.path, revision: `c${f.commits.length}` })) });
      }
      send(404, { error: "not_found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = async () => {
    server.closeAllConnections();
    server.close();
  };
  return f;
}
