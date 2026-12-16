// The worker's side of hop 1 (docs/v2/contract.md): plain HTTP calls to runtime-api.
import type { RosterRow } from "./rosterrow";
export interface WorkItem {
  id: string;
  kind: string;
  attempt: number;
  lease_until: string;
  payload: unknown;
}
export interface WorkResult {
  state: "done" | "cancelled" | "failed";
  result?: unknown;
  usage?: unknown;
  error?: string;
}

/** The worker no longer owns the item: its lease ran out, or another worker has it. */
export class LeaseLost extends Error {
  constructor() {
    super("lease lost");
  }
}

/** A run with this workflow id is already queued or running. */
export class AlreadyStarted extends Error {
  constructor() {
    super("already started");
  }
}

/** runtime-api refused to start a run: a guard (`too_deep`, `too_many`, `bad_parent`). The status is 422 or 429. */
export class SkillRunRefusedError extends Error {
  constructor(readonly status: number, readonly code: string, message = "refused") {
    super(message);
    this.name = "SkillRunRefusedError";
  }
}

export class ApiClient {
  workerId: string | null = null;
  constructor(private readonly base: string, private readonly token: string) {}

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "content-type": "application/json", ...(this.workerId ? { "x-worker-id": this.workerId } : {}) };
  }

  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const r = await fetch(this.base.replace(/\/+$/, "") + path, { method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body), signal });
    if (r.status === 409) throw new LeaseLost();
    if (!r.ok && r.status !== 204) throw new Error(`runtime-api ${method} ${path}: ${r.status} ${await r.text().catch(() => "")}`);
    return r;
  }

  async hello(version: string, slots: number): Promise<void> {
    const r = await this.call("POST", "/v1/workers/hello", { version, slots });
    this.workerId = ((await r.json()) as { workerId: string }).workerId;
  }

  /** Long-poll for one item. Returns null when none came (204) or the signal aborted. */
  async poll(waitSeconds: number, signal: AbortSignal): Promise<WorkItem | null> {
    try {
      const r = await this.call("GET", `/v1/work?wait=${waitSeconds}`, undefined, signal);
      return r.status === 204 ? null : ((await r.json()) as WorkItem);
    } catch (e) {
      if (signal.aborted) return null;
      throw e;
    }
  }

  async heartbeat(id: string): Promise<{ cancel: boolean }> {
    return (await (await this.call("POST", `/v1/work/${id}/heartbeat`, {})).json()) as { cancel: boolean };
  }

  /** Sends trace events. The answer says whether the item was cancelled. */
  async events(id: string, batch: { seq: number; kind: string; body: unknown }[]): Promise<{ cancel: boolean }> {
    return (await (await this.call("POST", `/v1/work/${id}/events`, batch)).json()) as { cancel: boolean };
  }

  /** The pool's agents. `null` when nothing changed since `since` (304). */
  async roster(since?: number, tag?: string): Promise<{ version: number; agents: RosterRow[] } | null> {
    // `tag` is the fingerprint of the registry values the worker holds (rosterTag): a rotated token changes it, and the version stays.
    const query = since === undefined ? "" : `?since=${since}${tag ? `&tag=${encodeURIComponent(tag)}` : ""}`;
    const r = await fetch(this.base.replace(/\/+$/, "") + "/v1/roster" + query, { headers: this.headers() });
    if (r.status === 304) return null;
    if (!r.ok) throw new Error(`runtime-api GET /v1/roster: ${r.status} ${await r.text().catch(() => "")}`);
    return (await r.json()) as { version: number; agents: RosterRow[] };
  }

  /** Puts a message in the queue (the worker's own `ask`: a Skill's steer for a person). */
  async sendMessage(m: { agent: string; conversation: string; channel: string; user?: string; text: string; fromSystem?: boolean; drewOn?: string[] }): Promise<void> {
    await this.call("POST", "/v1/messages", m);
  }

  /** Sets the schedule rows of one agent's group (`skills` or `drops`), and removes its other rows of that group. */
  /** An agent's Claude login as Cloud keeps it (cloud/logins.ts), or null when none is stored. The value is never put in an error. */
  async getLogin(agent: string, person?: string): Promise<string | null> {
    const q = person ? `?person=${encodeURIComponent(person)}` : "";
    const r = await fetch(this.base.replace(/\/+$/, "") + `/v1/logins/${encodeURIComponent(agent)}${q}`, { headers: this.headers() });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`runtime-api GET login: ${r.status}`);
    const v = ((await r.json()) as { value?: unknown }).value;
    return typeof v === "string" ? v : null;
  }

  /** Tells Cloud, through runtime-api, how an agent's login went (the login gate's outcome). Throws on a refusal, with the status only. */
  async postAuthState(agent: string, state: string, provider: string, person?: string): Promise<void> {
    await this.call("POST", `/v1/auth-state/${encodeURIComponent(agent)}`, { state, provider, ...(person ? { person } : {}) });
  }

  /** Tells Cloud, through runtime-api, of a platform failure of one of the agent's turns (#699). */
  async postAlert(agent: string, alert: { cause: string; tool: string; detail: string }): Promise<void> {
    await this.call("POST", `/v1/alerts/${encodeURIComponent(agent)}`, alert);
  }

  /** Stores an agent's Claude login in Cloud. False when the runtime keeps none (no Cloud). Throws on a failure, with the status only. */
  async putLogin(agent: string, person: string | undefined, value: string): Promise<boolean> {
    const q = person ? `?person=${encodeURIComponent(person)}` : "";
    const r = await fetch(this.base.replace(/\/+$/, "") + `/v1/logins/${encodeURIComponent(agent)}${q}`, { method: "PUT", headers: this.headers(), body: JSON.stringify({ value }) });
    if (r.status === 404) return false;
    if (!r.ok) throw new Error(`runtime-api PUT login: ${r.status}`);
    return true;
  }

  async putSchedules(agent: string, group: "skills" | "drops", rows: Record<string, unknown>[]): Promise<void> {
    await this.call("PUT", `/v1/schedules/${encodeURIComponent(agent)}`, { group, rows });
  }

  /** Starts a run of a Skill as its own work item. Throws `AlreadyStarted` when that run is still open. */
  async startSkillRun(workflowId: string, run: Record<string, unknown>, parent?: string): Promise<void> {
    const r = await fetch(this.base.replace(/\/+$/, "") + "/v1/skill-runs", { method: "POST", headers: this.headers(), body: JSON.stringify({ workflowId, run, ...(parent ? { parent } : {}) }) });
    if (r.status === 409) throw new AlreadyStarted();
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      // A guard of the start (too_deep, too_many, bad_parent) has a code of its own; the caller can go on with the other runs.
      let code = "";
      try {
        code = String((JSON.parse(text) as { error?: { code?: unknown } }).error?.code ?? "");
      } catch {
        code = "";
      }
      if (r.status === 422 || r.status === 429) throw new SkillRunRefusedError(r.status, code, `runtime-api POST /v1/skill-runs: ${r.status} ${text.slice(0, 200)}`);
      throw new Error(`runtime-api POST /v1/skill-runs: ${r.status} ${text.slice(0, 200)}`);
    }
  }

  /** The record of one item of one Skill. runtime-api keeps it, in the pool the token names. */
  async openSkillRecord(r: { agent: string; skill: string; instance?: string; itemKey: string; version?: number; trigger?: string; requestedBy?: string; forUser?: string }): Promise<void> {
    await this.call("POST", "/v1/skill-records", r);
  }

  async closeSkillRecord(r: { agent: string; skill: string; instance?: string; itemKey: string; status: "done" | "failed"; error?: string; result?: unknown }): Promise<void> {
    await this.call("PATCH", "/v1/skill-records", r);
  }

  /** `undefined` when there is no record. */
  async skillRecordStatus(q: { agent: string; skill: string; instance?: string; itemKey: string }): Promise<{ status: "running" | "done" | "failed"; attempts: number } | undefined> {
    const qs = new URLSearchParams({ agent: q.agent, skill: q.skill, itemKey: q.itemKey, ...(q.instance ? { instance: q.instance } : {}) });
    const r = await fetch(this.base.replace(/\/+$/, "") + "/v1/skill-records?" + qs, { headers: this.headers() });
    if (r.status === 404) return undefined;
    if (!r.ok) throw new Error(`runtime-api GET /v1/skill-records: ${r.status}`);
    return (await r.json()) as { status: "running" | "done" | "failed"; attempts: number };
  }

  async result(id: string, r: WorkResult): Promise<void> {
    await this.call("POST", `/v1/work/${id}/result`, r);
  }
}
