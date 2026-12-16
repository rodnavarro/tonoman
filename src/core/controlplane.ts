// Where the gateway's roster comes from (§1, the OSS/Cloud seam).
//
// Tonoman OSS owns the runtime: connectors, the router, the turn queue, the harness. It does NOT
// own multi-tenancy. But something has to answer "which agents do I serve", and that answer is
// exactly where the two products differ:
//
//   FileControlPlane      a settings.json on disk. What a self-hosted Tonoman uses, and what every
//                         existing deployment uses today. No Cloud, no database, no network.
//
//   RegistryControlPlane  a Tonoman Cloud registry over HTTP. Agents are ROWS, so creating one is
//                         an INSERT and renaming one takes effect on reload — rather than a pull
//                         request against infrastructure.
//
// Keeping this as one small interface is what stops multi-tenancy leaking into the runtime. The
// router, the queue and the harness never learn which one they are running under.
//
// Credentials are the part worth being careful about. The registry stores REFERENCES
// (`<secret>:<key>`), never tokens, and this resolver reads them from secrets mounted into the
// gateway's own pod. So a token is never in the database, never in an API response, and never in
// the roster that crosses the network — it is read from a file by the process that needs it.

import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { AgentConfig, Config } from "../config";
import { parseRef, readMountedSecret, registrySecretPath } from "./secretref";
import { load as loadFile } from "../config";

export interface ControlPlane {
  /** A name for logs — which plane answered. */
  name(): string;
  /** The roster to serve. Called at boot, and again on reload. */
  roster(): Promise<Config>;
}

/** The OSS default: read settings.json. */
export class FileControlPlane implements ControlPlane {
  constructor(private readonly path: string) {}
  name(): string {
    return `file:${this.path}`;
  }
  roster(): Promise<Config> {
    return loadFile(this.path);
  }
}

/** One agent as the registry describes it. Deliberately a plain shape rather than the Cloud
 *  schema's: this is a wire contract between two repositories, so it changes on purpose. */
export interface RegistryAgent {
  guid: string;
  name: string;
  tenant: string;
  tenantId: string;
  role?: string | null;
  harness?: string | null;
  model?: string | null;
  maxTurns?: number | null;
  identity?: string | null;
  authState?: string | null;
  inferenceMode?: string | null;
  /** WHICH provider answers a turn: `claude` (a Claude subscription) or `codex` (a ChatGPT one).
   *  Separate from `inferenceMode`, which is about WHOSE login, not whose model. Absent = claude. */
  inferenceProvider?: string | null;
  /** HOW a turn reaches a model (Cloud's inference route): `seat` (a Claude login, today's behaviour), `bedrock`, `anthropic_key` or `endpoint`.
   *  Absent = seat, so a roster that has never heard of this field is unchanged. The other three need no login. */
  inferenceRoute?: string | null;
  /** Post the work line of a turn in the chat (the roster's `config.showWorkLine`). Absent = off. */
  showWorkLine?: boolean | null;
  /** The route's plain settings: `region` for bedrock, `url` for an endpoint. Never a key. */
  inferenceSettings?: Record<string, string> | null;
  /** The registry refs of the route's keys that are set, by kind (`api-key`, `aws-access-key-id`, `aws-secret-access-key`, `key`). Refs, never values. */
  inferenceSecretRefs?: Record<string, string> | null;
  /** The address of the agent's page in the Hub: where a person who is not signed in to Claude goes to sign in. Absent on an older Cloud. */
  hubUrl?: string | null;
  credentialSecretRef?: string | null;
  channel: string;
  teamId: string;
  /** The channel's app: a Slack app id, or a Teams bot's Entra app id. */
  externalAppId?: string | null;
  botTokenRef?: string | null;
  appTokenRef?: string | null;
  allowedUsers?: string[] | null;
  principals?: { kind: string; value: string; label: string; accountId?: string }[];
  connections?: { kind: string; alias: string; scope: string; accountId: string | null; status: string; connectedAt?: string | null }[];
  /** Tools this Cloud serves the agent (D-CLOUD-TOOLS). */
  cloudTools?: { name: string; about: string; note?: string; commands: Record<string, { args: string[]; about: string; stdin?: string; file?: string }> }[];
  repoSkills?: { name: string; repoUrl: string; commit: string; path: string }[];
  /** flow → key → value, straight from `flow_property`. Opaque to the registry by design. */
  flows?: Record<string, Record<string, string>>;
  /** What the TENANT is trying to do. One sentence, shared by every agent the tenant has. */
  mission?: string;
  /** The tenant's display timezone, IANA. */
  timezone?: string;
  tools?: string[];
  /** Skills GRANTED and enabled for this agent — the catalogue row (name, version, requires) plus
   *  the per-agent attachment's `config`. The registry has already filtered to enabled grants; the
   *  worker finds the one that drives the voice flow by NAME (a Skill is code, not wire steps). */
  skills?: {
    instance?: string;
    bindings?: Record<string, { mode: string; copy?: string; credentials: { id: string; kind: string; alias: string; label?: string | null; scope?: string; accounts?: { accountId?: string | null; secretRef?: string | null; status?: string | null }[] }[] }>;
    /** When this copy was added (SKILL-COPY-STARTS-NOW in Tonoman Cloud). */
    since?: string | null;
    id: string;
    name: string;
    description?: string | null;
    requires?: unknown;
    version: number;
    config?: Record<string, unknown>;
    scheduleEnabled?: boolean;
  }[];
  /** The old name of `skills`, sent alongside it for one release (D-TALENT-IS-SKILL). */
  talents?: RegistryAgent["skills"];
  /** The vaults granted to the agent, counts by mode (Cloud #496). Absent on an older Cloud. */
  vaults?: unknown;
  secondbrain?: {
    id: string;
    label: string;
    repoUrl: string;
    branch?: string;
    subpath?: string;
    authKind?: string;
    secretRef?: string | null;
    readOnly?: boolean;
  }[];
  /** Outside credentials this agent has been GRANTED, identified by `(kind, alias)`. The alias is
   *  what makes more than one of a kind possible — a work calendar and a personal one are both
   *  `google`. `secretRef` names a row in the registry's `secret` table; the material never
   *  travels on the roster. */
  credentials?: {
    id: string;
    kind: string;
    alias: string;
    label?: string | null;
    /** 'shared' (one account for the whole tenant) or 'per_person' (each member's own). */
    scope?: string;
    /** The accounts implementing this connection. A shared connection has one, with `accountId`
     *  null; a per-person one has an account per member. The secret material never travels — only
     *  the `secretRef` into the gateway's mounted secret tree. */
    accounts?: {
      accountId?: string | null;
      externalAccount?: string | null;
      secretRef?: string | null;
      status?: string | null;
      expiresAt?: string | null;
    }[];
  }[];
}

export interface RegistryOptions {
  /** e.g. http://tonomancloud-api.prod-tonoman-cloud.svc.cluster.local:8080 */
  baseUrl: string;
  /** Bearer for /v1/system/*. Without it the API refuses, which is the intended failure. */
  token: string;
  /** Where mounted secrets live; a ref `foo:BAR` resolves to <secretsDir>/foo/BAR. */
  secretsDir?: string;
  /** Where to materialize each agent's identity, since the harness takes a FILE. */
  identityDir?: string;
  /** State root for the resulting Config. */
  stateRoot?: string;
  fetchImpl?: typeof fetch;
}

/** The name a registry agent has inside the worker: its stable guid, else the tenant-prefixed name. */
export function agentLocalName(a: RegistryAgent): string {
  return a.guid || `${a.tenant}-${a.name}`;
}

/**
 * PURE: the AgentConfig of one agent that Cloud's roster serves (a `RegistryAgent`). Both workers use it: the v1 worker
 * (`RegistryControlPlane.roster`) and the v2 worker, which reads the same entry from its runtime database. What needs I/O
 * is given in: the two channel tokens (read from their refs) and the identity file (written from the identity text).
 */
/** PURE: the vault counts of a roster entry, or undefined when they are not two whole, sensible counts (an older Cloud sends none; that is "unknown", never zero). */
export function vaultCounts(v: unknown): { read: number; write: number } | undefined {
  const c = v as { read?: unknown; write?: unknown } | null;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 100_000;
  return c && typeof c === "object" && ok(c.read) && ok(c.write) ? { read: c.read, write: c.write } : undefined;
}

/** PURE: whether the voice flow must be left out up front because the agent has no vault it may write to. Only on v2 (`v2`), only when Cloud says so (`write` is 0: absent is unknown), and not for a per-person flow, whose recaps are filed into each person's own vault, which the agent's grants do not count. */
export function voiceNeedsVault(v2: boolean, vaults: { write: number } | undefined, perPerson: boolean): boolean {
  return v2 && !perPerson && vaults?.write === 0;
}

export function agentConfigFromRegistry(a: RegistryAgent, r: { botToken: string; appToken: string; identityFile?: string }): AgentConfig {
  const localName = agentLocalName(a);
  const teams = a.channel === "teams";
  const { botToken, appToken, identityFile } = r;
  return {
    guid: a.guid,
    name: localName,
    // The tenant's own name for the agent, unprefixed — what it calls itself. `name` above is
    // now the guid; this is the one a person set and can rename, and the same whitelist hazard
    // applies: added at both ends, dropped here, it would vanish.
    displayName: a.name,
    // The tenant slug, carried so the worker can render the readable `${tenant}-${displayName}`
    // label in logs and match TONOMAN_AGENTS — the human-facing name that `name` used to be.
    tenant: a.tenant,
    // Empty on purpose: no per-agent container, because the pod is the sandbox. The harness
    // reads this to choose local-exec over `podman exec`.
    container: "",
    role: a.role ?? undefined,
    harness: (a.harness as AgentConfig["harness"]) ?? "claude-code",
    model: a.model ?? undefined,
    max_turns: a.maxTurns ?? undefined,
    system_prompt_file: identityFile,
    // Carried through so the runtime can refuse a turn and ask for a login, rather than
    // spending one to discover there is no credential.
    auth_state: (a.authState as AgentConfig["auth_state"]) ?? "unconfigured",
    // Shared unless the registry says per-person, so an agent with no opinion (and every
    // file-roster agent) keeps the single shared login.
    inference_mode: a.inferenceMode === "per_user" ? "per_user" : "shared",
    // Claude unless the registry says codex, so an agent with no opinion (and every file-roster
    // agent) keeps answering exactly as it does today. Same whitelist hazard as everything else
    // here: dropped from this map, a provider set in the Hub would silently do nothing.
    inference_provider: a.inferenceProvider === "codex" ? "codex" : "claude",
    // How a turn reaches a model (Cloud's inference route). Mapped explicitly like the rest, or a route set in the Hub would do nothing.
    ...(a.inferenceRoute ? { inference_route: a.inferenceRoute as NonNullable<AgentConfig["inference_route"]> } : {}),
    ...(a.showWorkLine === true ? { showWorkLine: true } : {}),
    ...(a.inferenceSettings ? { inference_settings: a.inferenceSettings } : {}),
    ...(a.inferenceSecretRefs ? { inference_secret_refs: a.inferenceSecretRefs } : {}),
    ...(a.hubUrl ? { hub_url: a.hubUrl } : {}),
    principals: a.principals ?? [],
    // Who has connected what (no ref, no token): the per-person Plaud poll reads it. Mapped explicitly like the rest.
    connections: a.connections ?? [],
    // The tools granted to the agent (TOOL-WEB-SEARCH, TOOL-WEB-FETCH). Mapped explicitly like the rest.
    granted_tools: a.tools ?? [],
    // The tools the Cloud serves it (D-CLOUD-TOOLS), the tenant's website among them.
    cloud_tools: a.cloudTools ?? [],
    // The tenant's own skills, from its repository (SKILL-FROM-YOUR-REPO).
    repo_skills: a.repoSkills ?? [],
    flows: a.flows ?? {},
    // Mapped EXPLICITLY, like everything else here. This mapping is a whitelist by design — the
    // runtime takes only what it understands — and the cost of that is real: a field added to
    // the roster and to the worker, but not to this list, is silently dropped in between. The
    // recap simply came out with no Alignment section, which looks exactly like a model
    // declining to judge.
    mission: a.mission ?? "",
    // Mapped here too, and this is the field that taught the lesson: `mission` was added to the
    // registry, the roster and the voice flow, and dropped in this whitelist in between.
    timezone: a.timezone ?? "UTC",
    // Same whitelist, same hazard: the voice flow finds its Skill by NAME among these grants,
    // so a Skill that arrives on the roster but is dropped here would leave the voice flow with
    // no grant and silently idle. A Skill is code, so only name/version/config travel.
    // `talents` is the same list from a Cloud not yet past the rename (D-TALENT-IS-SKILL).
    skills: (a.skills ?? a.talents ?? []).map((s) => ({
      name: s.name,
      version: s.version,
      config: s.config,
      // The schedule switch. Mapped like the rest: a field dropped here is a switch that does nothing.
      schedule_enabled: s.scheduleEnabled,
      // Which instance, and what its tools use (SKILL-INSTANCE-NAMED, SKILL-BINDING-PER-TOOL).
      instance: s.instance ?? s.name,
      since: s.since ?? undefined,
      bindings: Object.fromEntries(
        Object.entries(s.bindings ?? {}).map(([tool, b]) => [
          tool,
          {
            mode: b.mode,
            // Which copy of the tool this is (D-TOOL-COPIES in Tonoman Cloud): `plaud-2` reads its own logins.
            copy: b.copy,
            credentials: (b.credentials ?? []).map((c) => {
              const shared = (c.accounts ?? []).find((x) => (x.accountId ?? null) === null) ?? c.accounts?.[0];
              return {
                id: c.id,
                kind: c.kind,
                alias: c.alias,
                label: c.label ?? undefined,
                scope: c.scope,
                secret_ref: shared?.secretRef ?? undefined,
                status: shared?.status ?? undefined,
                // Each person's own login under it, by reference — never the value.
                accounts: (c.accounts ?? []).filter((x) => x.secretRef).map((x) => ({ secret_ref: x.secretRef ?? undefined, status: x.status ?? undefined })),
              };
            }),
          },
        ]),
      ),
    })),
    ...(vaultCounts(a.vaults) ? { vaults: vaultCounts(a.vaults) } : {}),
    // Present only when the tool is granted — the registry decides, not the runtime.
    secondbrain: (a.secondbrain ?? []).map((s) => ({
      id: s.id,
      label: s.label,
      repo_url: s.repoUrl,
      branch: s.branch,
      subpath: s.subpath,
      auth_kind: s.authKind,
      secret_ref: s.secretRef,
      read_only: s.readOnly,
    })),
    // A connection is a definition; its accounts arrive in `accounts`. The FLAT fields below
    // carry the SHARED account (the one every member uses, `accountId` null), which is every
    // connection today — so the calendar loop, contextNote and the `!connect` roster patch keep
    // reading `secret_ref`/`status` unchanged. `scope` and the full `accounts` ride along for
    // the per-member voice flow. Same whitelist hazard as everything else here: an account field
    // added to the roster and dropped in this map vanishes with no error.
    credentials: (a.credentials ?? []).map((c) => {
      const accounts = c.accounts ?? [];
      const shared = accounts.find((x) => (x.accountId ?? null) === null) ?? accounts[0];
      return {
        id: c.id,
        kind: c.kind,
        alias: c.alias,
        label: c.label ?? undefined,
        external_account: shared?.externalAccount ?? undefined,
        secret_ref: shared?.secretRef ?? undefined,
        status: shared?.status ?? undefined,
        expires_at: shared?.expiresAt ?? undefined,
        scope: c.scope,
        accounts: accounts.map((x) => ({
          account_id: x.accountId ?? null,
          external_account: x.externalAccount ?? undefined,
          secret_ref: x.secretRef ?? undefined,
          status: x.status ?? undefined,
          expires_at: x.expiresAt ?? undefined,
        })),
      };
    }),
    ...(teams
      ? { channel: "teams", teams: { app_id: appToken, app_password: botToken, tenant_id: a.teamId } }
      : {
          channel: "slack",
          slack: {
            team_id: a.teamId,
            app_token: appToken,
            bot_token: botToken,
            allowed_users: a.allowedUsers ?? [],
          },
        }),
  } as AgentConfig;
}

export class RegistryControlPlane implements ControlPlane {
  constructor(private readonly o: RegistryOptions) {}

  name(): string {
    return `registry:${this.o.baseUrl}`;
  }

  private get secretsDir(): string {
    return this.o.secretsDir ?? "/etc/tonoman/secrets";
  }
  private get identityDir(): string {
    return this.o.identityDir ?? "/root/.tonoman/identity";
  }

  /** Resolve a credential ref, in either scheme (see core/secretref.ts):
   *
   *    `<secret>:<key>`   a mounted Kubernetes secret — the original contract, unchanged.
   *    `registry:<ref>`   a row in the registry's own `secret` table, read back over the same
   *                       system-token API this roster came from and decrypted on the far side.
   *
   *  The second is how a Slack bot token and app-level token pasted into the Hub reach a running
   *  gateway: the API stores them encrypted and puts `registry:…` on the channel row. This is the
   *  half of that path that matters, because THESE are the refs it names — `botTokenRef` and
   *  `appTokenRef` are resolved here, while the roster is built, not by the worker's resolver.
   *
   *  Returns "" when the ref is absent or unreadable, whichever scheme — the caller decides whether
   *  that is fatal, because a missing bot token should disable ONE agent, never stop the gateway
   *  serving the others. */
  private async resolveRef(ref: string | null | undefined, guid?: string): Promise<string> {
    const p = parseRef(ref);
    if (!p) return "";

    if (p.kind === "registry") {
      // Scoped to the agent that owns it: a secret belongs to a tenant, and asking for one without
      // saying whose is the cross-tenant read the scoping exists to prevent. No guid, no request.
      if (!guid) return "";
      try {
        const f = this.o.fetchImpl ?? fetch;
        const r = await f(`${this.o.baseUrl.replace(/[/]+$/, "")}${registrySecretPath(guid, p.ref)}`, {
          headers: { authorization: `Bearer ${this.o.token}` },
        });
        // 404 is "nothing stored yet", which reads the same as an unmounted file and is the honest
        // answer for both. Anything else is worth a line: a 500 here means the row is unreadable,
        // and treating that as "no token" would skip an agent for the wrong reason.
        if (r.status === 404) return "";
        if (!r.ok) {
          console.error(`registry: secret ${p.ref} for ${guid} returned HTTP ${r.status}`);
          return "";
        }
        return ((await r.json()) as { value?: string }).value ?? "";
      } catch (e) {
        console.error(`registry: secret ${p.ref} for ${guid} failed — ${(e as Error).message}`);
        return "";
      }
    }

    return readMountedSecret(p.ref, this.secretsDir); // refuses anything that could climb out of the mount
  }

  /** The harness takes an identity FILE, and the registry holds identity TEXT. Writing it out on
   *  each roster load is what makes an edit in the Hub take effect on reload. */
  private async writeIdentity(name: string, identity: string): Promise<string | undefined> {
    if (!identity.trim()) return undefined;
    const file = path.join(this.identityDir, `${name.replace(/[^A-Za-z0-9_-]/g, "_")}.md`);
    await fs.mkdir(this.identityDir, { recursive: true });
    await fs.writeFile(file, identity, "utf8");
    return file;
  }

  async roster(): Promise<Config> {
    const f = this.o.fetchImpl ?? globalThis.fetch;
    const r = await f(`${this.o.baseUrl}/v1/system/roster`, {
      headers: { authorization: `Bearer ${this.o.token}` },
    });
    if (!r.ok) {
      throw new Error(`registry: roster ${r.status} ${(await r.text()).slice(0, 200)}`);
    }
    const body = (await r.json()) as { agents: RegistryAgent[] };

    const agents: AgentConfig[] = [];
    for (const a of body.agents) {
      // The agent's STABLE identity is its guid, and that is now what keys the worker end to end —
      // the `wired` map, the Temporal workflow inputs, the session store, the on-disk credential and
      // identity dirs. It was `${a.tenant}-${a.name}`, which changed the moment somebody renamed the
      // agent: the rename re-keyed everything and orphaned the login on disk. The guid never moves,
      // so a rename is now invisible to the worker's plumbing and reaches only how the agent calls
      // itself (displayName). The tenant-prefixed name lives on as `label`, for logs and the
      // TONOMAN_AGENTS filter, where a human — not the machine — is the reader.
      const label = `${a.tenant}-${a.name}`;
      const localName = agentLocalName(a);

      if (a.channel !== "slack" && a.channel !== "teams") {
        console.error(`registry: skipping ${label} — channel "${a.channel}" is not wired here yet`);
        continue;
      }
      // Teams (TEAMS-WORKER-SERVES): the bot's Entra app id, its secret by reference, and the customer's
      // Microsoft tenant (`teamId`). Slack: its two tokens.
      const teams = a.channel === "teams";
      const [botToken, appToken] = await Promise.all([
        this.resolveRef(a.botTokenRef, a.guid),
        teams ? Promise.resolve(a.externalAppId ?? "") : this.resolveRef(a.appTokenRef, a.guid),
      ]);
      if (!botToken || !appToken) {
        // One agent's missing credential must not take the whole gateway down with it.
        console.error(
          `registry: skipping ${label} — could not resolve ${!botToken ? "bot" : "app"} token ` +
            `(looked under ${this.secretsDir})`,
        );
        continue;
      }

      const identityFile = await this.writeIdentity(localName, a.identity ?? "");

      agents.push(agentConfigFromRegistry(a, { botToken, appToken, identityFile }));
    }

    return {
      state_root: this.o.stateRoot ?? "/root/.tonoman",
      health_addr: "127.0.0.1:8787",
      agents,
      // The pod is the sandbox: there is no per-agent container to exec into, because an agent is
      // a row. `claude` is spawned as a direct child of this process.
      local_exec: true,
      stream: { cursor: "", edit_interval_ms: 1200 },
    } as Config;
  }
}

/** Pick a plane from the environment. Cloud sets TONOMANCLOUD_API_URL; everything else keeps
 *  reading its file, so no existing deployment changes behaviour by upgrading. */
export function controlPlaneFrom(env: NodeJS.ProcessEnv, configPath: string): ControlPlane {
  const baseUrl = env.TONOMANCLOUD_API_URL;
  if (!baseUrl) return new FileControlPlane(configPath);
  return new RegistryControlPlane({
    baseUrl,
    token: env.TONOMANCLOUD_API_TOKEN ?? "",
    secretsDir: env.TONOMAN_SECRETS_DIR,
    identityDir: env.TONOMAN_IDENTITY_DIR,
    stateRoot: env.TONOMAN_STATE_ROOT,
  });
}
