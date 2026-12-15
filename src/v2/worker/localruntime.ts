// The v2 worker serves the sign-in and usage service ITSELF (second-brain#628).
//
// The turn code the v2 worker shares with v1 (src/worker/worker.ts) asks a small HTTP service for two things:
//   POST /auth/*  the Claude sign-in (the #626 page, `!connect claude`)
//   GET  /usage   the 5h and 7d windows of the login a turn ran on (the footer)
// In v1 that service runs next to the worker, in a sidecar that shares its credential folder. The v2 worker pod has one container and no sidecar,
// so both calls had nothing to answer them: no sign-in, and a footer with no 5h and 7d.
//
// The service is the same code (src/agent/server.ts), started in this process on 127.0.0.1 only, with a token made at start and kept in memory.
// The login folder it reads is this process's own. A worker that is given AGENT_RUNTIME_URL uses that service and starts none.

import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

export interface LocalRuntime {
  url: string;
  close(): void;
}

/** Starts the service on a free loopback port and tells the turn code where it is (AGENT_RUNTIME_URL, AGENT_RUNTIME_TOKEN in `env`).
 *  Answers undefined, and starts nothing, when the operator already gave an address. */
export async function startLocalRuntime(env: NodeJS.ProcessEnv = process.env): Promise<LocalRuntime | undefined> {
  if (env.AGENT_RUNTIME_URL) return undefined;
  const { serveRuntime } = await import("../../agent/server");
  const token = randomBytes(24).toString("hex");
  const server = serveRuntime({ port: 0, host: "127.0.0.1", token });
  await new Promise<void>((ok, no) => {
    server.once("listening", () => ok());
    server.once("error", no);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  env.AGENT_RUNTIME_URL = url;
  env.AGENT_RUNTIME_TOKEN = token;
  return { url, close: () => void server.close() };
}
