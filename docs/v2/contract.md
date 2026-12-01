# Runtime v2: the contract between its parts

This file is the one source of truth for the interfaces of runtime v2. The why, the order and the additive rule are in the plan, `docs/runtime-v2-plan.md` in Tonoman Cloud. This file has only the interfaces. Each lane builds to it. To change an interface, change this file in the same PR.

The decisions behind this contract (no Temporal, pull only, the gateway, pools, secrets by reference, the turn token) are in `docs/v2/decisions.md`. They are not repeated here.

## Terms
- **runtime-api:** the process `tonoman api`. It is the only process that opens the runtime database.
- **runtime-worker:** the process `tonoman worker`. It pulls work from runtime-api over HTTP and runs a harness. It never opens a database and never listens on a port for work.
- **Cloud:** Tonoman Cloud (`cloud-api` and the Hub). The runtime calls Cloud. Cloud never calls the runtime.
- **Work item:** one unit that a worker claims: a turn, a skill run or a reload.
- **Lease:** the time until which a worker owns a claimed work item. A heartbeat extends it.
- **Pool:** a worker pool (Cloud `docs/definition/objects/worker-pool.md`). Each agent and each work item has one pool. A worker claims only its pool's work.

## Entry points
- v2 is added beside v1 (the plan says why). New code goes in `src/v2/`.
- The v2 entry points are `tonoman api` and `tonoman worker --v2`. The flag goes away at the cutover.
- Code that v1 and v2 share stays where it is. Make a seam in it (below); do not copy it.

## Code layout (`rodnavarro/tonoman`)
| Folder | Holds | Lane |
|---|---|---|
| `src/v2/db/` | Drizzle schema, migrations, the `pg` pool | A |
| `src/v2/queue/` | enqueue, claim, lease, cancel, schedules (pure SQL functions over a `pg` client) | A |
| `src/v2/api/` | the HTTP server of `tonoman api` (Node `http`, no framework) | A, then B and D add routes |
| `src/v2/worker/` | the pull loop, slots, the turn context, the event poster | A |
| `src/v2/channels/` | Slack under the advisory lock, the Hub connector, the Teams relay | B |
| `src/v2/cloud/` | the pull link to Cloud (hop 2) | C |
| `src/v2/gateway/` | the inference gateway | D |
| `deploy/v2/` | the runtime Containerfile and the runtime-only Helm chart | D |

The five-container compose is in Tonoman Cloud, because it holds Cloud's private services. This repository is public: no host names, client names or secrets in it.

## Seam 1: the turn context (replaces `Context.current()` from Temporal)
`src/worker/activities.ts` uses Temporal's `Context.current()` for three things only: `heartbeat(note)`, `cancellationSignal` and `cancelled`. Lane A adds `src/worker/turncontext.ts`:
```ts
export interface TurnContext {
  heartbeat(note?: unknown): void;
  readonly cancellationSignal: AbortSignal;
  readonly cancelled: Promise<never>; // rejects when the signal aborts
  readonly workId?: string; // the v2 work item of the turn. Only the v2 worker sets it.
  readonly events?: { emit(kind: "reply", body: Record<string, unknown>): void }; // the work item's event recorder. Only the v2 worker sets it. The Hub connector emits its replies here.
}
export function currentTurn(): TurnContext; // AsyncLocalStorage; falls back to Temporal's Context in v1
export function runInTurn<T>(ctx: TurnContext, fn: () => Promise<T>): Promise<T>;
```
`activities.ts` calls `currentTurn()` instead of `Context.current()`. v1 behaviour does not change. The v2 worker calls `makeActivities(deps).runTurn(input)` inside `runInTurn`. So the turn code (prompt, harness, brains, gates, channel posting) is reused as it is.

## Seam 2: the gates before a turn
Today `src/worker/worker.ts` runs these steps between a received message and `signalWithStart`, in this order: the access check (speaker gate), the policy check, a pasted login code, a `!command`, and the login gate (`per_user` credential files or `auth_state`).
- runtime-api runs none of them. It does only what the queue needs: it stores the message, and it handles `/stop` and `/new` (cancel; `/new` also clears the session key).
- Lane A moves the steps into one function, `admit(agent, envelope)` in `src/worker/admit.ts`. v1 calls it before `signalWithStart`. The v2 worker calls it when it claims a turn, before it runs the harness. A message that `admit` stops ends the work item as `done` with no turn.
- So each gate stays in one place, and it runs where the credential files are (the worker's homes).

## Seam 3: where replies go
- The worker posts a turn's reply to the channel itself, with the connector's send side, as v1 does (`conn.reply(...)`). This is safe: `SlackConnector` opens its socket only in `receive()`, and the worker never calls `receive()`.
- runtime-api holds only the inbound side of a channel: the Slack socket, the Teams relay and the Hub messages.
- The Hub is a connector like the others: `src/v2/channels/hub.ts`. Its `reply()` posts the turn's events to runtime-api (`POST /v1/work/:id/events`). runtime-api sends them to Cloud.
- A Hub reply is an event of the turn: `kind: "reply"`, body `{op: "send"|"update"|"finalize", id, conversation, text}` (`id` counts the messages of the reply from 1). The Hub connector emits it into the turn's own recorder (`TurnContext.events`), so it shares one `seq` with the trace's events, and a retry stays safe. The worker makes one recorder for each work item, and runs the gates, the turn and the notices inside `runInTurn` with `workId` and `events` set.
- Teams: a `teams` item's `payload.activity` is the raw Bot Framework activity (Cloud has checked its token). `teamsInbound` (`src/v2/channels/teams.ts`) reads the text (mentions stripped, an agent command in its `!` form, `/new` and `/stop` left for the queue), the sender (Entra id) and the reply address (`ConvRef`). The address is saved on the conversation (`channel_ref`, migration 0010) and goes in the turn payload and the restart `notice` payload as `channelRef`. Before the gates, the turn and the notice, the worker calls `Connector.adopt?(conversation, channelRef)` (`TeamsConnector` keeps it as if it had seen the activity). Not done in runtime-api: the roster check and attachments (they need the bot's secret).
- **An agent answers each conversation through the connector of that conversation's channel**, which the work item carries, not through the connector of the agent's own channel (`src/v2/worker/channelview.ts`). An agent in Slack can also be talked to in the Hub: a Hub conversation replies through the Hub connector (`reply` events), a Slack one through Slack, a Teams one through Teams.
- **One conversation key belongs to one agent** (`src/v2/channels/keys.ts`). Slack makes one key for a channel, so every bot in it would share a key, and the queue holds one row for each key. In the queue, a Slack key is `<agentId>:<key>`. The receiver adds the prefix. The worker takes it off before the gates, the turn and the notice, and puts it on again for a Skill's steer (`POST /v1/messages`). Two agents in one Slack channel, in one pool or in two, each get their own conversation. Teams ids are per bot and Hub keys already hold the agent, so they stay as they are. A message that the queue refuses is logged and skipped: it never ends the receiver.
- Slack: `src/v2/channels/slacklock.ts`. A runtime-api instance takes a Postgres advisory lock (`hashtext(lockKey)`) on its own connection (not one of the pool's), and only the holder runs `receive()` and calls `enqueueMessage`. The others retry every 5 s and take over when the lock frees. The lock is per runtime database: it fences the replicas of one runtime, not two runtimes. An agent that the roster disabled has no receiver. The environment tokens `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` go to one Slack agent without tokens; with two such agents, neither starts.

## The runtime database (`tonoman_runtime`), owned by lane A
All ids are text (UUID or the channel's own key). All times are `timestamptz`.
- `pool (id, name, slots_cap, token_hash, created_at)`: `token_hash` is the sha256 (hex) of the pool's worker token. `slots_cap` is the most items the POOL runs at once, all its workers together (the `slots` of the pool config; 4 when not set). An item runs when its lease is live. A claim that would pass the cap gets nothing: the long poll waits and asks again, and it is never an error. A dead worker's item counts until its lease ends. So with more than one worker, raise the pool's `slots` to the sum of the workers' slots.
- `worker (id, pool_id, version, slots, last_seen_at)`
- `agent (id, pool_id, config jsonb, config_version)`: the roster, as runtime-api last pulled it from Cloud.
- `conversation (id, agent_id, pool_id, channel, ready_at, session_epoch, open_turn_id)`: `id` is the v1 conversation key. One row per conversation. The lease of a running turn is on its `work` row, not here. `session_epoch` goes up with `/new`.
- `message (id, conversation_id, user_id, text, media jsonb, from_system, received_at, turn_id null)`: `turn_id` is set when a turn takes the message.
- `turn (id, conversation_id, pool_id, user_id, state, attempts, session_key, partial, error, created_at, started_at, ended_at, worker_id)`: `state` is `queued | running | done | cancelled | failed`.
- `work (id, kind, pool_id, ref_id, state, lease_owner, lease_until, attempts, cancel_requested, payload jsonb, result jsonb, usage jsonb, error, created_at, started_at, ended_at)`: `kind` is `turn | skill_run | reload | job | notice`. `state` is `queued | running | done | cancelled | failed`. The claim reads this table only.
- `job (id, pool_id, agent_id, idempotency_key, request_hash, work_id, metadata jsonb, created_at)`: one row per `POST /v1/jobs`. `(pool_id, idempotency_key)` is unique. The job's state, result and usage are read from its `work` row.
- `run_event (id bigserial, work_id, seq, at, kind, body jsonb)`: the trace. `kind` is `text | tool | done | error | usage | prompt`.
- `schedule (id, agent_id, pool_id, skill, cron, tz, next_run_at, last_work_id, enabled)`
- `skill_run (id, schedule_id null, agent_id, skill, state, created_at, ended_at)`
- `sealed_credential (pool_id, name, sealed bytea)`
- `cloud_cursor (pool_id, name, value)`: where the push to Cloud stopped (`events`: the last `run_event` id scanned; `runs`: the last run time sent).
- `agent` also has `source` (`file` or `cloud`: where it came from) and `enabled` (false when the Cloud roster no longer names a `cloud` agent).

## Queue rules (lane A; each rule has a test on a real Postgres)
- **Enqueue a message:** one transaction, serialized per conversation. It upserts `conversation`, inserts `message`, sets `ready_at = least(now() + 1.5 s, first_unread_at + 8 s)`, and makes sure the conversation has one queued `turn` work item (`ref_id` = the conversation id; at most one queued per conversation).
- **Steer:** a new message from the **same** user while that user's turn runs marks the turn `cancelled` with `error = 'steered'` and sets `cancel_requested` on its work item. A message from **another** user waits. `/stop` does the same with `error = 'stopped'`, and also deletes the queued turn and the unread messages. `/new` does what `/stop` does, and adds 1 to `session_epoch`. The commands are not stored as messages.
- **Claim:** `claimWork` takes one `work` row of the worker's pool with `FOR UPDATE SKIP LOCKED`, whose `lease_until` is null or past. For a turn it also needs: the conversation's `ready_at` has passed (a retry does not wait for it), and no other turn of the conversation holds a valid lease. It sets the lease to now + 10 s (the claim lease). The worker's first heartbeat makes it 30 s (see "A claim is confirmed by a heartbeat"). Then `claimNext` takes the untaken messages of **one user only**, the user whose message waits longest, into a new `turn` row (its id is the work id) and builds the payload: `{turnId, conversation, agent, channel, user, text (the messages joined by a newline), fromSystem, mediaPaths, sessionKey, resume, afterInterruption}`. Messages of other users stay unread and get a new queued turn. A retry of the same turn gets the same payload and takes no messages.
- **Session:** `sessionKey` is v1's `<conversation>#<user>`, plus `~<session_epoch>` after a `/new`. `resume` is true when an earlier turn with that key ended `done` or `cancelled`. `afterInterruption` is true when the latest ended turn of the conversation was `steered`. Each person has their own session in a thread, so two people's messages never merge.
- **Heartbeat:** extends the lease by 30 s. The answer says `cancel: true` when the turn is cancelled. While a turn runs, the worker sends a heartbeat (or an event post) at least each 1 s, so a cancel reaches the harness within 1 s.
- **End of a turn:** `POST /v1/work/:id/result` stores the end state on the work item and on the `turn` row (state, partial text, attempts), and frees the conversation.
- **Lease expired:** another worker can claim the work. `attempts + 1`. After 3 attempts the work item is `failed` with `worker_lost`, the `turn` is `failed`, and runtime-api adds a work item of kind `notice` with payload `{conversation, agent, channel, notice: "restart"}`. A worker that claims it posts v1's restart notice (`RESTART_NOTE`) to the channel. runtime-api never posts to a channel.
- **Schedules:** `cron` has 5 fields (minute hour day-of-month month day-of-week) and is read in the zone `tz` (default `UTC`). `upsertSchedule` sets `next_run_at` when a schedule is new or its cron or zone changed. Each runtime-api instance runs a tick each 15 s. It claims due `schedule` rows (enabled, `next_run_at` past) with `SKIP LOCKED`. For each, it moves `next_run_at` to the next time after now, so a long miss runs once, not once per missed time. If `last_work_id` is still queued or running, it skips the run. Otherwise it inserts a `skill_run` row and a `work` item of kind `skill_run` (`ref_id` = the skill run, payload `{schedule, skillRun, agent, skill}`), and sets `last_work_id`. A schedule whose cron cannot be read is switched off. The result of the work item sets the `skill_run` state (and a work item lost 3 times fails it).

## Sessions and homes
- A turn resumes with `--resume <session>`. The session files are in the turn user's home under `TONOMAN_HOMES_ROOT`.
- **Decision:** the workers of one pool share one homes volume (a named volume in the compose, a `ReadWriteMany` volume in Helm). So a turn that moves to another worker finds its session.
- The turn-user lock (`locked()` in `src/harness/turnusers.ts`, a kernel `flock`) is on the same volume, so it holds across workers on one host. For a pool on several hosts, the lock moves to runtime-api. That is later work, not v2.

## The v1 workflows and their v2 home
| v1 (Temporal) | v2 |
|---|---|
| `conversationWorkflow` | the queue: `message`, `conversation`, `turn`, work kind `turn` |
| `tryTurnWorkflow` | work kind `turn` with `capture: true`. The events go to Cloud (`POST /v1/runtime/events`), and Cloud's `/try` waits for the `done` event, as it now waits for the worker. |
| `runSkillWorkflow`, `runTalentWorkflow` | work kind `skill_run`. The worker runs the workflow's body as a plain function over the same activities. |
| `skillsTickWorkflow`, `agendaTickWorkflow`, `dropsPollWorkflow`, `plaudPollWorkflow` | a `schedule` row each. Its tick makes a `skill_run` work item that runs the same body. |

## Credentials
- **Worker → runtime-api:** a worker token that runtime-api issues per pool (stored hashed on `pool`). The token names the pool. A worker never names its pool itself.
- **runtime-api → Cloud:** runtime-api holds the Cloud pool credential of each pool it serves (from `/v1/pool/enrol`), sealed in `sealed_credential`. It runs one `sync` loop per pool. So a pool sees only its own agents in Cloud (`POOL-SEES-ONLY-ITS-OWN`), as today, and Cloud needs no new kind of credential.

## Hop 1: worker ↔ runtime-api (lane A)
Auth: `Authorization: Bearer <worker token>`. After `hello`, a worker sends `x-worker-id: <workerId>` on every other call. A call on an item the worker does not own answers `409 lease_lost`. `GET /healthz` needs no token.
| Call | Body / answer |
|---|---|
| `POST /v1/workers/hello` | `{version, slots}` → `{workerId, roster version}` |
| `GET /v1/work?wait=30` | long-poll. `204` when nothing comes. `200 {id, kind, attempt, lease_until, payload}`. For a turn, `payload` is v1's `TurnInput` plus `sessionKey` and `resume: boolean`. |
| `POST /v1/work/:id/heartbeat` | `{note?}` → `{cancel: boolean}` |
| `POST /v1/work/:id/events` | `[{seq, kind, body}]` → `{cancel: boolean}`. `seq` makes a retry safe. |
| `POST /v1/work/:id/result` | `{state: done|cancelled|failed, partial?, error?, usage?}` |
| `GET /v1/roster?since=<version>` | `{version, agents: [{id, source, config}]}`: the pool's enabled agents; `304` when not changed. `source` is `"file"` or `"cloud"`, and it decides the shape of `config` (see "The roster has two shapes of row") |
| `POST /v1/messages` | `{agent, conversation, channel, user?, text, media?, fromSystem?, drewOn?}` → `202 {kind: "message", messageId, steered}`, or `{kind: "command", command, cancelledRunning}` for `/stop` and `/new`. The inbound route of the queue: it calls `enqueueMessage` for an agent of the worker's pool. The worker uses it for a Skill's steer (`ask`). Channels inside runtime-api call `enqueueMessage` directly. `404 unknown_agent`. `409 conversation_id_taken` when the conversation key belongs to another pool: a key is the channel's own id, so only the pool that made the conversation may add to it, change it or `/stop` it, and for any other pool nothing is written |
| `PUT /v1/schedules/:agent` | `{group: "skills" \| "drops", rows: [{id, skill, cron, tz?, enabled?, input}]}` → `200 {rows}`. Sets the agent's rows of that group and removes its other rows of that group, all or nothing (a row that did not change keeps its next run). The pool comes from the token and the agent from the path. `404 unknown_agent`, `400` for a bad cron, a row outside the group, or a bad body, `409 schedule_id_taken` when a row id already belongs to another pool or another agent (nothing of the call is kept; the id format is not what protects it, the update is guarded by the owner) |

## Hop 2: runtime-api → Cloud (lane C)
Auth: the pool's Cloud credential (see Credentials). All calls go out from runtime-api.
The skill catalogue is not part of this hop. The platform registers it, once, with the system token: `tonoman skills register` (run by the stack at boot and by the Cloud deploy). A runtime does not register skills, and Cloud refuses a pool credential on that route.
| Call | Purpose |
|---|---|
| `GET /v1/runtime/sync?since=<version>&wait=25` | long-poll. Answers the roster, the config, the change version, and the inbound items that Cloud queued (Hub chat messages, Teams activities, "run this skill now"). This replaces `wake`, `reload`, `brain-pushed`, `skill-run` and `try`. |
| `POST /v1/runtime/ack` | `{items: [id]}`: the inbound items that runtime-api stored. Cloud deletes them. |
| `POST /v1/runtime/events` | the turn events for the Hub chat, in order, per work item. Cloud fans them out to the Hub over SSE. |
| `POST /v1/runtime/runs` | run summaries: agent, conversation, user, state, times, tokens, cost. No message text. |
| `PUT /v1/pool/heartbeat` | the existing heartbeat, with `{version, workers, queued, running, freeSlots}` |
| `POST /v1/runtime/traces/:requestId` | the answer to a trace request (below) |

**Bodies and answers** (built in `src/v2/cloud/` here and `tonomancloud-api/src/runtime/link.ts` in Cloud):
- `sync` answers `{version, roster, items}`. `roster` is `{agents: [...]}`, the same JSON Cloud serves a v1 worker at `/v1/system/roster`, one entry per agent with `guid`. It is `null` when `since` equals `version`. runtime-api stores each entry unchanged in `agent.config`. An item is `{id, kind, agentId, payload, createdAt}` with `kind` one of `chat | teams | skill_run | trace_request`. The item `id` is the message id (chat, teams) or the work id (skill_run), so an item sent twice is stored once.
- `ack` takes `{items: [id]}` and answers `{acked: n}`. runtime-api acknowledges only the items it stored.
- `events` takes `{agent, item, events: [{seq, kind, body}]}`. `seq` makes a retry safe.
- `runs` takes `{runs: [{key, agent, conversation?, user?, kind, state, startedAt?, finishedAt?, tokensIn?, tokensOut?, costUsd?}]}`. `key` is the work id. Cloud updates a run by `key`. There is no message text.
- `PUT /v1/pool/heartbeat` takes `{version, workers, queued, running, freeSlots}`.
- A pool names an agent that is not its own: Cloud answers `404`.
- Enrolment: a pool config entry may name `cloudEnrolEnv`, the variable that holds the one-time token from the Hub. At start, runtime-api exchanges it at `POST /v1/pool/enrol` and seals the credential in `sealed_credential` (name `cloud`) with `TONOMAN_SEAL_KEY` (64 hex characters). `TONOMAN_CLOUD_URL` turns the link on.

**Schedules (read only).** The Hub shows the runtime schedules. The source of a schedule is the agent's skills in Cloud; runtime-api fills its `schedule` table from the roster. Like a trace, the Hub asks: Cloud queues an item `schedules_request` `{requestId}` and runtime-api answers with `POST /v1/runtime/traces/:requestId` and `{schedules: [{id, agent, skill, cron, tz, nextRunAt, lastRunAt, lastState, enabled}]}`. Cloud keeps no copy.

**One cloud-api process (until #380).** The waiting `sync` polls, the pending trace and schedule requests, and the Hub's SSE listeners live in the memory of one cloud-api process. With two or more replicas, a reply that reaches another replica never reaches an open stream, and a wake-up on another replica reaches a waiting poll only at its 5 s recheck. #380 solves this with Postgres LISTEN/NOTIFY. Until then, run one cloud-api replica.

**What a runtime keeps at home, and what it sends.**
- `events` carries only the answer of a Hub chat: events of kind `reply` and `error` (the failure of the turn, not the error of one attempt: `attempt: true`), of a conversation whose channel is `hub`. The prompt, the tool calls and their output stay in the runtime and are asked for through a trace request. Events of a Slack or Teams turn, a job or a skill run are not sent. A run summary (`runs`) is sent for every run.
- One refusal does not stop the link. A call that Cloud answers with `404` (for example an agent that is not that pool's in Cloud) is skipped and the cursor moves past it. Any other failure keeps the cursor before the failed group and is tried again at the next round. The heartbeat has its own timer, every 30 s, and does not depend on a round succeeding.
- The roster is the truth for agents that came from Cloud (`agent.source = 'cloud'`). An agent that is no longer in the roster is disabled (`enabled = false`, and the roster version goes up): it is not in the worker roster and takes no job. An agent that came from the standalone file (`source = 'file'`) is never changed or disabled by Cloud, and the file never changes an agent that came from Cloud. When an agent moves between two pools of one runtime, the pool that names it takes it, in either order.
- A `skill_run` item from Cloud is "Run it now". Its payload is `{skill, instance?, item, user?, force?, requestedBy?}`: `user` is the person's chat id and `requestedBy` is the account that pressed the button. The runtime starts the run of that one item as `!skill` and a poll start it (`skillRunStart`), so the three dedupe by the same workflow id: a `run-skill` work item and a `skill_run` record, or nothing when that run is still queued or running. A Skill this runtime does not have is acknowledged and starts nothing. Cloud answers the button "queued" when the pool is online and 409 when it is not. The run's state comes later from its run summary.
- A `teams` item carries the raw Bot Framework activity in `payload.activity`, after Cloud has checked the JWT. An item this runtime cannot store is not acknowledged and not dropped; the loop waits 5 s after a round that left such an item.
- `TONOMAN_SEAL_KEY` is needed whenever a pool holds a sealed Cloud credential. With `TONOMAN_CLOUD_URL` set, a sealed `cloud` credential and no key (or a wrong key), runtime-api fails at start. Exchanging an enrolment token without the key fails and is logged; runtime-api starts without the link for that pool.

**Traces stay in the runtime database.** To show one, the Hub asks Cloud. Cloud puts a trace request in the queue that `sync` answers, and the waiting long-poll returns at once. runtime-api answers with `POST /v1/runtime/traces/:requestId`. Cloud keeps no copy.

## Jobs an app starts and waits for (#381 in Tonoman Cloud)
An app in the same install starts a job and reads its result. Nothing calls the app back.

**Auth:** `Authorization: Bearer <pool credential>`. The credential names the pool. The app gets the token from its own secret. A job runs on that pool, and the app sees only that pool's jobs (others answer `404`).

### `POST /v1/jobs`
```json
{
  "agent": "categorize-bank-lines",
  "input": { "any": "JSON value" },
  "resultSchema": { "type": "object", "properties": {}, "required": [] },
  "idempotencyKey": "app-chosen-unique-string",
  "instructions": "optional text added after the agent's own instructions",
  "timeoutSeconds": 300,
  "metadata": { "optional": "object, given back as it is" }
}
```
- `agent`: an agent id in the runtime's config. The agent's config holds its instructions and its model. Required.
- `input`: any JSON value. The model gets it as JSON. Required.
- `resultSchema`: a JSON Schema (draft 2020-12). The result must match it. Required.
- `idempotencyKey`: 1–200 characters, unique per pool. Required.
- `instructions`, `timeoutSeconds` (default 300, maximum 900), `metadata`, `mcpServers`: optional. See "MCP servers of a job" below.

**Answers:**
- `202 {"id": "<job id>", "state": "queued", "createdAt": "<ISO time>"}`: a new job.
- `200`, with the same body as `GET /v1/jobs/:id`: a job with this key already exists, and the request is the same. It does not run again.
- `409 {"error": {"code": "idempotency_conflict", ...}}`: the key exists with a different request.
- `400` (bad request, or `resultSchema` is not a valid schema), `401` (no or bad credential), `403` (`tools_not_allowed`), `404` (`unknown_agent`), `413` (`too_large`), `503` (`mcp_not_available`).

#### MCP servers of a job
A job may bring its own MCP servers (tool servers of the app) with `mcpServers`:
```json
"mcpServers": [{ "name": "crm", "url": "https://crm.example.com/mcp", "headers": { "Authorization": "Bearer ..." } }]
```
- At most 5 servers. `name`: 1–40 letters, digits, `_` or `-`, and unique in the list. `headers`: at most 5, each value 1–4096 characters on one line.
- `url` must be `https`. `http` is allowed only for `localhost`, `127.0.0.1`, `host.containers.internal` and the hosts the operator allows (below). That is the check of the NAME. The address the name resolves to is checked too (see below): on some podman setups `host.containers.internal` resolves to a link-local address (`169.254.x.x`), which is always refused, even when the host is allowed. An allowed host must resolve to a private address that is not link-local. For a local test, use the name of a container on the stack's network. A url with a user name or password is refused. A url that points at a cloud metadata address (`169.254.169.254`, the whole `169.254.0.0/16` range, `metadata.google.internal`, and the same address in another notation) is refused with `400`.
  - The rule covers **addresses** and the listed metadata names (a dot at the end of a name is ignored). What a name **resolves to** is checked by the worker, and the connection is **pinned** to the answer (`src/v2/worker/mcppin.ts`). Before the run the worker resolves the name of each server ONCE. If a name does not resolve (no answer, no address, or no answer in 5 seconds), or any one of its addresses is a metadata or link-local address (`169.254.0.0/16`, `fe80::/10`, and the forms in the list above), the job ends `failed` with `mcp_server_unreachable`, naming the server by name, before the harness is started. Otherwise the worker starts a small proxy that listens on `127.0.0.1` only, and the config file gives the harness the proxy's url (`http://127.0.0.1:<port>/<random token>/<server name>/<path of the url>`) in place of the server's. The proxy connects to the addresses that were checked, and to no other: a name that answers differently at a second lookup (DNS rebinding) cannot move the connection. The name stays the server's name for TLS (SNI and certificate) and for the `Host` header. The proxy takes the server only from the checked config (a request with another token, another name, or an absolute url gets `404`), does not follow or pass on a redirect (`502`: the harness would follow it to the real name), drops the answer headers that name another place (`Location`, `Content-Location`, `Link`, `WWW-Authenticate`), and streams both ways (server-sent events work). The headers of the job are sent by the harness, as before. The proxy stops when the run ends, however it ends. The harness of such a job gets `NO_PROXY` and `no_proxy` with `127.0.0.1` and `localhost` added to what the worker held (without it, a worker that has `HTTP_PROXY` or `HTTPS_PROXY` would make the harness send its call to the proxy of the pin through that other proxy, and the server would fail). Limits: a server that needs a redirect, or OAuth discovery, does not work through the proxy. An `https` server is reached with its own name for SNI and for the certificate check, never the address (tested with a generated certificate: a certificate for another name, or an untrusted one, is refused). An upstream that stays silent is not cut by the proxy: the run's time limit ends it.
  - `https://[::1]/` and private ranges (`10.x.x.x`, `192.168.x.x`) are allowed on purpose: the app is trusted. `http://127.0.0.1:<port>` inside the install pod can reach runtime-api itself. It needs the pool token, so the risk is low.
- **Hosts for http (operator).** `TONOMAN_JOB_MCP_ALLOWED_HOSTS` in runtime-api's environment is a comma list of exact host names (Helm: `mcp.allowedHosts`). An `http` url may also use these hosts, for example the service name of an app's MCP server in a cluster or on a container network. It is empty by default. A job cannot set it. A bad value (a wildcard, a scheme, a port, a path, a metadata name or a link-local address) stops runtime-api at start, and the message names the setting. The list only widens `http`: a metadata or link-local address is refused even if it is listed. Names are lower case and a dot at the end is ignored. The claim gives the worker the list, so the worker applies the same rule.
- **Tools.** The agent's config still decides. An agent that does not allow tools answers `403 tools_not_allowed`. For a job with `mcpServers`, the servers of the job are the **only** tools: the harness has no built-in tool. A job uses only the servers it brings.
- **Harness.** The worker writes the servers into a per-run MCP config file (mode 600, in the run's own folder, never on a command line) and gives its path to Claude Code (`--mcp-config`). Codex has no equivalent: a job with `mcpServers` needs the `claude-code` harness. The worker deletes the file and its folder when the run ends (done, failed, cancelled or timed out). A worker that crashes leaves no file for long: at start it removes job folders older than one hour. A job with `mcpServers` does not run with turn users.
- **Servers that do not work.** Every server of the job must be usable before the model is asked. Claude Code reports each server (`connected` or not, and the tools it listed) in its first line. If a server is not connected (refused, no DNS, timeout, needs sign-in), or it connected but listed no tool, or the harness did not report it at all (each server the job brought must be in the list), the worker stops the run and the job ends `failed` with `error.code` `mcp_server_unreachable`. The message names the server by its **name** only, never its url or a header. The model is never asked, so the job cannot end `succeeded` with an answer made without its tools. The job is not retried.
- **Credentials.** The header values are stored **sealed** with `TONOMAN_SEAL_KEY`. A runtime without this key answers `503 mcp_not_available`. The values are never in `GET /v1/jobs`, the job input, the prompt, the trace, `run_events` or a log. Only the worker that claims the job gets them. The sealed value is deleted when the job ends (any end, also a cancel) and with the job.
- **Idempotency.** The request hash covers `agent`, `input`, `resultSchema`, `instructions`, `timeoutSeconds`, `metadata`, and the **names and urls** of the servers. It does **not** cover the headers. A retry with the same key and a new token is the same request: it answers `200` with the first job, and the new token is **not** used. The first job wins. The same key with other servers (a name or a url) is `409`.

### `GET /v1/jobs/:id?wait=30`
`wait` is 0–30 seconds. With `wait`, the answer comes when the job ends or when `wait` ends, whichever is first.
```json
{
  "id": "<job id>",
  "agent": "categorize-bank-lines",
  "state": "queued | running | succeeded | failed | cancelled",
  "attempts": 1,
  "createdAt": "<ISO time>", "startedAt": "<ISO time or null>", "endedAt": "<ISO time or null>",
  "result": { "only when state is succeeded": "matches resultSchema" },
  "error": { "code": "schema_mismatch | timeout | model_error | harness_error | worker_lost | cancelled | mcp_server_unreachable", "message": "text for a person" },
  "usage": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "costUsd": 0 },
  "traceId": "<run id; GET /v1/runs/:traceId gives the trace>",
  "traceUrl": "<a link to the run in the Hub, or null>",
  "metadata": {}
}
```
- `result` is kept 7 days after the job ended. After that it is `null` and the job has `"resultExpired": true`. The rest of the job is kept for 90 days (see "Retention").
- `traceUrl` is the address of the run in the Hub. runtime-api builds it from `TONOMAN_TRACE_URL_TEMPLATE` (an https address with `{id}` where the trace id goes; Cloud gives it, an app never builds it). It is `null` when the runtime has no template, as a standalone runtime has none.
- `error` is present only when `state` is `failed` or `cancelled`.
- `worker_lost`: the job's worker stopped 3 times (the lease expired 3 times).

A job that does not exist, or that is older than 90 days, answers `404 {"error": {"code": "unknown_or_expired", ...}}`. The app cannot tell the two apart.

### `GET /v1/jobs?since=<time>&limit=<n>`
The jobs of the caller's pool, **newest first** (then by id, descending). Each job has the fields of `GET /v1/jobs/:id` without `result` (it has `resultExpired` when that is true). The answer is `{"jobs": [...]}`.
- `since`: an ISO time such as `2026-11-30T10:00:00Z`. Jobs created at that time or after it. Without it, the newest jobs.
- `limit`: a whole number from 1. The default is 50. A number above 200 is 200.
- `400` for a `since` or a `limit` that is not valid. Another pool's jobs are never in the list.

### `POST /v1/jobs/:id/cancel`
Cancels a queued or running job. Answers the job, as `GET` does.

### How a job runs
- One harness run (Claude Code), with the agent's instructions, the request's `instructions`, the input and the schema. No tools, unless the agent's config allows them.
- **Cost.** A job runs Claude Code in a minimal profile: none of the account's settings (no CLAUDE.md, memory, skills or plugins), no skill list, no saved session, and a short fixed system prompt of the runtime's own in place of Claude Code's. The agent's instructions, the input and the schema are the user message, so the system prompt and the tool list are the same for every job and a provider's prompt cache can reuse them. Measured with the same request and the same answer: a job with no tools had 8.6k tokens in its prompt before and 0.7k after; a job with one MCP tool, 20k before and 2.9k after. (The gateway's usage rows show the real cost per run.)
- The worker checks the model's answer against `resultSchema`. An answer that is not JSON, or does not match, fails the job with `schema_mismatch`. It does not retry.

### Retention
Each hour, runtime-api first clears the result, the prompt (it holds the input) and the trace of every job that ended more than 7 days ago, and then deletes every job that ended more than 90 days ago. A job that has not ended is never cleared or deleted. `GET /v1/runs/:traceId` of a job older than 7 days has no events.

### Limits
| What | Limit |
|---|---|
| `input` | 256 KiB of JSON |
| `resultSchema` | 32 KiB |
| `instructions` | 16 KiB |
| `result` | 256 KiB |
| `timeoutSeconds` | 300 by default, 900 at most |
| The result of a job, its prompt and its trace are kept | 7 days after it ended |
| The metadata of a job (state, error, usage and cost, times, trace id, your `metadata`) is kept | 90 days after it ended; then the job is gone |

## The roster has two shapes of row
A row of the `agent` table, and so of `GET /v1/roster`, is `{id, source, config}`. The worker reads `config` by `source` (`configFromRoster`, `src/v2/worker/runtime.ts`). This is the one place that says what each shape is.

| | `source = "file"` (the standalone config file) | `source = "cloud"` (the roster that the Cloud link pulls) |
|---|---|---|
| `id` | the agent's name (`agents[].id` of the file) | the agent's guid |
| `config` | `{instructions, model, tools, config?}` | the entry that Cloud's roster serves, as it is (`guid`, `name`, `tenant`, `channel`, `inferenceMode`, `authState`, `principals`, `skills`, `credentials`, ...) |
| the AgentConfig the worker uses | `config.config`, with `name` = the id. Without `config.config` the agent is job-only | `agentConfigFromRegistry(config, ...)` (`src/core/controlplane.ts`), with `name` = the guid |
| what takes jobs | `instructions`, `model`, `tools` | the same keys, when Cloud has them |

- **One mapper.** The v1 worker turns a Cloud entry into its AgentConfig with `agentConfigFromRegistry`. The v2 worker calls the same function. The names differ (the Cloud entry has `inferenceMode`; the AgentConfig has `inference_mode`), and nothing else maps them.
- **What the v2 worker adds for a Cloud entry:** the identity text is written to a file (`$TONOMAN_IDENTITY_DIR`, else `$TONOMAN_STATE_ROOT/identity`, else `~/.tonoman/identity`), because the harness takes a file. The channel tokens are read from `botTokenRef` and `appTokenRef` (see "Tokens by reference" below); a row with no ref takes `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` from the environment in `wire`. A Cloud entry whose channel is not `slack` or `teams` is left out, as v1 leaves it out.
- A row with no `source` (an older runtime-api) is read as `"file"`.
- **Tokens by reference (#396).** The roster row of a Cloud agent carries the refs `botTokenRef` and `appTokenRef` (`<secret>:<key>`), never a value. The worker reads each ref from its mounted secrets directory (`$TONOMAN_SECRETS_DIR`, default `/etc/tonoman/secrets`): the file `<dir>/<secret>/<key>`, trimmed (`src/v2/worker/secrets.ts`; the reader `readMountedSecret` in `src/core/secretref.ts` is the one v1 uses). Each agent gets its own tokens, so one worker serves more than one Slack agent. A ref whose parts are not names (one path segment of letters, digits, `.`, `_`, `-`; not `.` or `..`) is refused. A ref that cannot be read leaves that one agent out, with a log line that names the ref and never a value. It does not fall back to the environment tokens, which belong to another agent. A row with no ref keeps the environment tokens. Apart from the Slack receiver below, runtime-api never opens the directory. `registry:<ref>` refs (a Slack app made in the Hub) are resolved by runtime-api, not by the worker: it asks Cloud (`POST /v1/runtime/secrets/resolve`, the pool credential, only for the agents of its own pool, in batches of 200) and sends the values in the roster row as `resolved: {botToken, appToken}`. A value is kept in memory for 60 s (15 s for a ref Cloud did not resolve), and is never stored, logged or traced; a ref with no value leaves that one agent out, and the log names the agent and the ref. The worker never talks to Cloud. `GET /v1/roster?since=<version>&tag=<tag>` answers 304 only when the version and the tag are the same, where the tag is a short hash of the values the worker holds (`rosterTag`; it holds no value): a token that Cloud rotated changes the values and not the version, so the worker gets the new ones and builds again (cloud#422). A request with no tag gets the full answer when there are values. runtime-api opens the mount, and asks Cloud for registry refs, for one purpose besides the roster: the Slack inbound socket of a Cloud agent (`src/v2/channels/inbound.ts`, with the same mount in its pod, and the same `RegistryRefs`). Each Cloud Slack agent gets its own socket under its own lock, with its own tokens, held in memory only. An agent whose ref cannot be read is skipped (the log names the ref once, never a value) and is started at a later scan when the file appears. The environment tokens go only to ONE agent that has no tokens and no refs. One socket for each Slack app: of the agents of one pool that have the same app token, the first by id keeps its socket, and the others get none (two sockets on one app lose messages); the log names the agent that was skipped and the one that keeps the app, never a token, and the tokens are compared by a hash in memory. **The workspace of a frame.** When an agent's Slack team id is known (`slack.team_id` of a file agent, `teamId` of a Cloud entry), its connector drops any event, slash command or interaction whose frame names another team (it acks the frame first, so Slack does not send it again), and the receiver logs it once a minute for that agent: the log names the agent and a count, never the team or a token. A frame that names no team is not called foreign, and an agent with no team id is not checked. The team id is part of the receiver's key, so a changed team id restarts the socket.
- **A disabled agent** (`agent.enabled = false`: Cloud no longer names it, or an operator turned it off) is left out of the roster, and nothing new starts on its name: `POST /v1/messages`, `POST /v1/skill-runs`, `PUT /v1/schedules/:agent` and `POST /v1/jobs` all answer `404 unknown_agent`. Work that is already running for it can still heartbeat, post events and report its result, and be cancelled: the work-item routes do not ask. Its existing schedule rows are skipped by the schedule tick: a due row of an agent that is disabled (or has no agent row in its pool) makes no run, and its `next_run_at` still moves on to the next slot. So when the agent is turned on again, nothing runs at once and there is no burst of the missed slots. Items from Cloud (hop 2) of kind `chat`, `teams` and `skill_run` ask the same question in `applyItem`: for a disabled agent the item is acknowledged and not queued. A Hub `chat` item for a disabled agent (one that this pool has, with `enabled = false`) is also answered: runtime-api writes a finished `notice` work item (id `off-<item id>`, so a repeated item gives one reply) with one `reply` event, `"This agent is switched off."`, and the push to Cloud sends it like the reply of a turn. No worker is involved. `pushEvents` takes the agent, the conversation and the channel of a `notice` from its payload.

## Configuration of a standalone runtime
A runtime that is not enrolled in Cloud reads its pools and agents from one JSON file. An enrolled runtime gets the same data from `sync` instead.

**The file** (`TONOMAN_CONFIG`, for example `/etc/tonoman/runtime.json`):
```json
{
  "pools": [
    { "name": "default", "slots": 2, "appTokenEnv": "TONOMAN_POOL_TOKEN", "workerTokenEnv": "TONOMAN_WORKER_TOKEN" }
  ],
  "agents": [
    { "id": "example-agent", "pool": "default", "instructions": "What the agent does.", "model": "us.anthropic.claude-haiku-4-5-20251001-v1:0", "tools": false },
    { "id": "chat-agent", "pool": "default", "config": { "channel": "slack", "displayName": "Chat agent" } }
  ]
}
```
- A token is never in the file. The file names the environment variable that holds it.
- `slots` is the most items the pool runs at once (see the `pool` table). It is a whole number from 1 to 100000, or left out (4). Any other value (0, a negative number, a fraction, text, `null`) stops the start with a message that names the pool. A pool value that comes from Cloud, such as a `slots` or `max_concurrent_activities` in an enrolment answer, is not read today: the pool's cap is only from this file. If a later change reads one, a bad value must not stop the runtime: it is logged and the default (4) is used.
- `appTokenEnv`: the credential an app sends to `/v1/jobs`. `workerTokenEnv`: the token the pool's workers send on hop 1.
- `model` is optional; the default is `TONOMAN_DEFAULT_MODEL`. `tools` is `false` by default.
- `instructions` is for jobs. `config` is the agent's full v1 configuration (`AgentConfig`: channel, principals, `inference_mode`, skills, brains and so on): the value that `wire()` takes, and what Cloud's roster gives the v1 worker. An agent **with** `config` can take turns. An agent **without** it is job-only. An agent needs `instructions` or `config`. runtime-api stores the whole entry in `agent.config` as `{instructions, model, tools, config?}`, and `GET /v1/roster` returns it. Cloud's sync (lane C) will fill the same shape, with `config` mapped by the same code that v1's registry control plane uses.

**runtime-api** (`tonoman api`):
| Variable | Meaning |
|---|---|
| `PORT` | default `8080` |
| `DATABASE_URL` | the runtime database |
| `TONOMAN_CONFIG` | the file above |
| `TONOMAN_GATEWAY_SECRET` | signs gateway tokens; the same on every replica |
| `TONOMAN_BEDROCK_REGION` | turns on the Bedrock gateway. Credentials come from the default AWS chain (in a cluster, the pod identity). |
| `TONOMAN_BEDROCK_MODELS` | comma-separated model or inference profile ids the gateway forwards; empty = any |
| `TONOMAN_ANTHROPIC_API_KEY` | turns on the Anthropic gateway (for tests and API-key installs) |
| `TONOMAN_TRACE_URL_TEMPLATE` | the address of a run in the Hub, with `{id}`; it gives a job its `traceUrl`. https (http only for localhost). Unset: `traceUrl` is `null` |
| `TONOMAN_PRICES` | JSON of prices over the built-in ones, in dollars for a million tokens (see "Usage of a model call") |
| `TONOMAN_BUDGET_DEFAULT` | the budget of every agent that has none of its own (see "Budgets"): JSON `{"unit": "usd", "perAgent": {"day": 5}, "perUser": {"day": 1}}` |
| `TONOMAN_BUDGET_STATUS` | the HTTP status of a call over a budget; default 402 |
| `TONOMAN_OPENAI_UPSTREAMS` | turns on the model-server route (see "Model servers through the gateway"): JSON `{"<name>": {"url": "http(s)://...", "key": "...", "models": {"<friendly>": "<server name>"}, "proxy": "http://..."}}` |
| `TONOMAN_OPENAI_KEYS` | JSON `{"<name>": {"key": "...", "allow": ["<upstream name>"]}}`: named keys for callers that are not a work item |
| `TONOMAN_OPENAI_MAX_BODY` | the largest streamed request body of that route (a recording), in bytes; default 200 MB |
| `TONOMAN_OPENAI_MAX_JSON` | the largest JSON request body of that route, in bytes; default 10 MB |
| `TONOMAN_OPENAI_TOKEN_UPSTREAMS` | comma-separated upstream names that a work item's token may call. Default: all. A work item's token has no scope of its own unless this is set; only a named key has one (`allow`) |
| `TONOMAN_DEFAULT_MODEL` | the model of an agent that names none |
| the variables the config file names | the pool tokens |

**runtime-worker** (`tonoman worker --v2`):
| Variable | Meaning |
|---|---|
| `TONOMAN_API_URL` | runtime-api, for example `http://tonoman-runtime-api:8080` |
| `TONOMAN_WORKER_TOKEN` | the pool's worker token |
| `TONOMAN_WORKER_SLOTS` | work items at once; default 2. **Do not set more than 2** until a lapsed claim no longer counts as an attempt: a lapsed claim counts, and 3 of them fail the item (see "A claim is confirmed by a heartbeat") |
| `TONOMAN_INFERENCE` | `bedrock` or `anthropic`: the harness reaches the model through the gateway. `subscription`: the harness uses the Claude login in its home, as v1 does (`D-LOGIN-IN-CHANNEL`), and the gateway is not used. |
| `TONOMAN_GATEWAY_SERVES_LOGINS` | `1` with `TONOMAN_INFERENCE` on a gateway: the login gate asks nothing, because the gateway is the credential (agents that the registry marks per-user, or not signed in, run anyway). Off by default. It is a billing decision of the operator: those agents then use the platform's gateway credential, not the person's own login. The chart value is `gatewayServesLogins` (infra repo). |
| `TONOMAN_TURN_USERS` | optional (v1 meaning). Empty = the harness runs as the worker's own user. |
| `TONOMAN_JOB_UID` | the Linux user number a job's harness runs as, when `TONOMAN_TURN_USERS=on`; default `20000` |

**What the worker gives the harness.** The work item carries a gateway token (`issueToken` in `src/v2/gateway/gateway.ts`), made by runtime-api at claim time. The harness environment is allowlisted, and gets:
- Bedrock: `CLAUDE_CODE_USE_BEDROCK=1`, `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`, `ANTHROPIC_BEDROCK_BASE_URL=$TONOMAN_API_URL/v1/llm/bedrock`, `AWS_REGION` (any value; the gateway signs for its own region), `ANTHROPIC_MODEL`, `ANTHROPIC_CUSTOM_HEADERS="x-tonoman-gateway-token: <token>"`.
- Anthropic: `ANTHROPIC_BASE_URL=$TONOMAN_API_URL/v1/llm/anthropic`, `ANTHROPIC_API_KEY=unused`, `ANTHROPIC_MODEL`, `ANTHROPIC_CUSTOM_HEADERS` as above.
- Never an AWS credential, a database URL or a pool token.

**The turn token (cloud#408).** When the work item has a `turnToken` and a `cloudApiUrl`, the harness of a turn, and of a skill run, also gets `TONOMAN_API_URL` (the address) and `TONOMAN_TOKEN` (the token), in every inference mode, as environment variables of that run only (`turnTokenEnv`). Never on a command line. The turn key is not in the work item and never reaches the worker. A work item with no token gets neither variable.

Checked with Claude Code 2.1.332: in Bedrock mode it sends `ANTHROPIC_CUSTOM_HEADERS` and `POST <base>/model/<model id, not encoded>/invoke-with-response-stream`. It also sends `GET <base>/inference-profiles` without the header; the gateway answers it `401`, and Claude Code goes on.

**Subscription mode.** With `TONOMAN_INFERENCE=subscription` the harness gets the model name and, when the worker has one, `CLAUDE_CODE_OAUTH_TOKEN`. It gets nothing else. Its login folder is `$CLAUDE_CONFIG_DIR`, or `$HOME/.claude`, so a worker that is not root can write it.

## Runs and traces (#369 in Tonoman Cloud)
A run is one work item. Its trace is the `run_event` rows that the worker posted with `POST /v1/work/:id/events`. Traces stay in the runtime database.

**Events the worker sends for a job.** `seq` counts from 1, so a retried post changes nothing. The worker joins text deltas, and sends a batch each 500 ms while the run goes on.
| `kind` | `body` |
|---|---|
| `prompt` | `{text, model}`: what the harness was asked |
| `text` | `{text}`: a piece of the model's answer |
| `tool` | `{tool, text}`: a tool the harness used |
| `usage` | tokens, cost and model: `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd, model, contextTokens, ...}` |
| `done` | `{text, capped}`: the final answer |
| `error` | `{message}`: the turn failed for good. The trace also has `{message, attempt: true}`: the error of one harness attempt, which the turn code may repair and run again. It stays in the trace and is never sent to the Hub chat. |

**Routes.** Auth: the pool's app token. A pool sees only its own runs (others answer `404`).
- `GET /v1/runs?limit=50&before=<ISO time>&state=&kind=&agent=`: newest first. Answers `{runs: [...], next}`. `next` is the `before` value for the next page, or `null`. `limit` is 1-200.
- `GET /v1/runs/:id`: one run with its `events: [{seq, at, kind, body}]` in order.
- A run: `{id, kind, agent, jobId, state, attempts, model, createdAt, startedAt, endedAt, tokens: {input, output, cacheRead, cacheWrite}, costUsd, error?}`. `state` is `queued | running | succeeded | failed | cancelled`. For a job, `id` is the job's `traceId`.

## Turns and notices on the worker
- A `turn` item: the worker reads the roster (`GET /v1/roster`, again when its version changes), builds the agents with `wire()` and the turn deps with `buildTurnDeps()` (`src/worker/worker.ts`; v1 calls the same function), then: `admit()` (a message it stops ends the item `done` with no turn), then `runTurn` inside `runInTurn`, then `POST /v1/work/:id/result`. A cancel (from a heartbeat) aborts the turn code. A turn that throws tells the channel (as v1's workflow does) and ends `failed`. A turn runs at most 20 minutes.
- Sessions: the queue owns them. The turn code asks for a session by its v1 key. The worker answers from the payload: the id comes from `sessionKey` (a hash of it, in the shape of a UUID), and `isNew` is `!resume`.
- A `notice` item: the worker posts `RESTART_NOTE` (`src/turnfailure.ts`) to the conversation through the agent's connector, and ends the item `done`.
- The `schedule` table is filled by the worker (see "Schedules of the Skills").

**Events of a turn.** A turn posts the same kinds as a job, through the same recorder: `prompt` (the whole prompt the harness got), `text`, `tool`, `usage`, `done`, `error`. For Claude Code, a `tool` event has `{tool, input, output, isError, inputCut, outputCut}`: one event for each call, made when the tool answers (a call that never answers is recorded at the end, with `output: null`). Input and output are cut at 8,000 characters. For another harness, a `tool` event has `{tool, input: <preview>, output: null}`. A turn shows in `GET /v1/runs` with `kind: "turn"` and the agent from its payload. Its `usage` is the usage of the turn.

## `wait` and liveness
- `wait` on `GET /v1/work` and `GET /v1/jobs/:id` is a whole number of seconds from 0 to 30. No `wait` means 0. Anything else (`31`, `-1`, `abc`, `1.5`) answers `400 bad_request`. The check runs before any lookup.
- Worker liveness: the worker touches a file each time runtime-api answers it: a poll (a work item or "nothing yet") or the heartbeat of a running item (about each second, so a job of 900 s keeps it fresh): `$TONOMAN_ALIVE_FILE`, else `$HOME/.tonoman-alive`. A worker that cannot reach runtime-api stops touching it. `tonoman worker --v2 --alive <maxAgeSeconds>` starts nothing. It exits 0 when the file is that fresh, 1 when it is older or missing, and 2 for a bad argument. A chart probes it with an exec probe.

## Skill runs on the worker
The bodies of v1's Skill workflows are plain functions in `src/worker/skillbody.ts` over a `SkillEnv` (the activities, `sleep`, `patched`, starting a run, failures). v1 passes Temporal's own (`workflows.ts`). The v2 worker passes plain ones (`src/v2/worker/skills.ts`): the same activities that the turn runtime builds, a real timer, `patched` always true, and failures it can tell apart. `workflows.golden.test.ts` records the order of calls of each body.
- A `skill_run` work item has `payload: {body, input, ...}`. `body` is `skills-tick`, `agenda-tick`, `drops-poll`, `plaud-poll` (from a schedule: its `skill` column, with its `input` column, default `{agent}`) or `run-skill` (the run of one item). The worker runs that body on that input, and ends the item `done`, or `failed` with the error, or `cancelled`.
- A body that starts the run of one item (v1: `startChild`) calls `POST /v1/skill-runs` `{workflowId, run}` (worker token). It makes a `run-skill` item and a `skill_run` record, answers `202 {started: true}`, and answers `409 already_started` while a run with the same `workflowId` is queued or running **in the same pool** (a unique index on the pool and the id: the id is the caller's choice, so another pool's run with the same id is another run). Once that run has ended, the same id may start again, and the Skill's own guard (`skillGate`) decides. `404 unknown_agent` for an agent that is not in the pool.
- A Skill run started from a turn (`!skill`) uses the same route. The worker starts the capability plane (`startSkillPlane`, the function v1 uses) when it builds its runtime, so a Skill's CLI can run.

## Skill records (#392)
A Skill record is the durable note about one item of one Skill (for example one Plaud recording). v1 keeps it in Cloud's registry. A v2 pool has no system call to that registry, so runtime-api keeps it, in the table `skill_record` (primary key: pool, agent, Skill, instance, item key). `run-skill` reads it to skip an item that is `done` or past its launch budget. The agent's file tool closes it. It is not the `skill_run` table: that one is the work item of one run.
- All routes take the **worker token**. The pool is the token's. `404 unknown_agent` for an agent that is not in the pool, so a pool cannot open, close or read another pool's record. Every query names the pool as well.
- `POST /v1/skill-records` `{agent, skill, itemKey, instance?, version?, trigger?, requestedBy?, forUser?}` is a launch. The record becomes `running` and `attempts` goes up by one.
- `PATCH /v1/skill-records` `{agent, skill, itemKey, instance?, status: "done"|"failed", error?, result?}` closes it. `404 no_record` when it was never opened.
- `GET /v1/skill-records?agent=&skill=&itemKey=&instance=` answers `{status, attempts, error?, result?}`, or `404 no_record`.
- Limits: `result` is at most 64 KiB (serialized) and `error` at most 2000 characters. A `result` or `error` that looks like a credential (a Slack or Anthropic token, a bearer header, a JWT, a private key) is refused with `400 record_rejected`, and the record does not change.
- The worker gives the turn code `runtimeSkillRun(client)` as `deps.skillRun` (`src/v2/worker/skillrecord.ts`). It is best-effort as in v1: a write that fails is logged and never stops a recording, and a status that cannot be read means "no record".

## Schedules of the Skills
- **One rule for v1 and v2.** `scheduleSpecs` (`src/worker/schedulespec.ts`) decides what an agent's Skills put on a schedule, from its grants, its timezone, its voice settings and the number of connected drop-watch logins. v1 builds its Temporal schedules from it (`skillsTemporalSchedule`, `dropsTemporalSchedule`). The v2 worker builds rows from it (`scheduleRows`).
- **The worker fills the rows**, not runtime-api: the voice settings and the connected logins are the worker's own facts. After it builds its runtime, and each time a Skill changes what is scheduled (the same hooks v1 calls), it sends the rows of that agent to `PUT /v1/schedules/:agent`.
- **Rows.** The agent's one clock is a row `skills:<guid>:every` on the recap interval, and a row `skills:<guid>:at:HH:MM` for each brief time, in the agent's timezone. Each runs `skills-tick`, which asks which copies are due. The drop watcher is one row `drops:<guid>` that runs `drops-poll` with `{agent, version, channel}`; when the Skill's schedule is switched off the row stays with `enabled: false`.
- **A cron cannot do every interval.** An interval goes up to the next step that divides the hour (1, 2, 3, 4, 5, 6, 10, 12, 15, 20 or 30 minutes), then to whole hours that divide the day, and more than 12 hours is once a day. Never faster than a minute. v1's 60 s drop jitter is not kept (the schedule tick is 15 s).
- **One tick of a kind at a time for an agent.** The tick skips a row while any `skill_run` item with the same body and agent is queued or running, from any row. The check holds an advisory lock per agent and body, so two runtime-api instances take turns. This replaces v1's schedule overlap SKIP across rows.
- **A tick runs for the time it was scheduled.** The item has `scheduledAt` (the `next_run_at` the tick consumed), and the Skill body's `startedAt` is that time, so a brief claimed late by a busy worker still runs for its minute (v1: the workflow start time).
- **Agents that left.** When the config file no longer lists an agent, its rows are deleted. The agent's rows of a group are replaced by each `PUT`.


## The worker waits for runtime-api

runtime-api may not listen when a worker starts (a fresh database takes about 7 s to migrate), or it may restart while the worker runs. The worker never exits for this. It tries `hello` again after 1 s, then 2 s, 4 s, up to 15 s between tries, and logs `waiting for runtime-api (<error>)` at most once each 30 s. A failed poll waits the same way and then says `hello` again, because a new runtime-api may not know the worker. A failed heartbeat or roster look is logged and does not stop the worker or its item.

## Model servers through the gateway

`POST /v1/llm/openai/<name>/<path>` forwards to an OpenAI-compatible model server (faster-whisper, Ollama) that the config of the runtime names (`TONOMAN_OPENAI_UPSTREAMS`). It replaces a LiteLLM proxy.
- **Paths:** only `/audio/transcriptions`, `/chat/completions`, `/embeddings` (POST) and `/models` (GET). The path is checked after decoding: no `.` or `..`, no empty segment, no encoded slash, backslash or NUL, no trailing slash. The query is not passed on. The upstream URL and its proxy come from the config only, never from a request.
- **Callers:** a work item (its gateway token, `x-tonoman-gateway-token`), or a named key (`Authorization: Bearer <key>`) with a scope of upstream names (`403` outside it). Keys are compared in constant time. No credential gives `401`; an upstream name that is not configured gives `404`.
- **Upstream key and proxy:** the upstream's own key is added by the gateway and never sent to the caller; the credentials of the caller are not sent on. An upstream may have an `http` `proxy` (for example a tailnet egress): its requests, and only its, go through it with CONNECT.
- **Bodies:** a JSON request body is read, and `model` is mapped with the `models` of the upstream. Any other body (a multipart recording) streams through, up to `TONOMAN_OPENAI_MAX_BODY` (`413` over it). A JSON answer is read to find its `usage` (or `duration` for audio); other answers stream. `502` when the upstream cannot be reached, `504` when it does not start to answer in 10 minutes.
- **Moving a caller needs no code.** Both callers already take an OpenAI-style provider row (`url`, `model`, `key`; the key is sent as `Authorization: Bearer`). Plaud transcription: set the provider `url` to `$TONOMAN_API_URL/v1/llm/openai/<name>` and its `key` to a named key. The wiki reindex: set `SECONDBRAIN_LLM_URL` to `$TONOMAN_API_URL/v1/llm/openai/<name>` and `SECONDBRAIN_LLM_KEY` to a named key. The model names stay the same, because the upstream's `models` map turns them into the server's names.
- **What a caller cannot do:** the path is checked as the client sent it, before any URL clean-up. The upstream's key never goes back, in any shape of answer. The key is taken out in these forms: itself, URL-encoded, and base64 at the three alignments. A JSON answer is parsed and the key is replaced inside its strings, after the escapes are read (so `up-...` is found too); JSON that does not parse is scrubbed as text. Any other answer with a status below 400 (text, a stream of events) passes through a scrub that keeps back only the end of a chunk that could be the start of the key, so a key that is cut between two chunks is found, and ordinary text is not delayed. A `401` or `403` of the upstream, and any failure that is not JSON, becomes a fixed text with the status kept; a header that holds the key, a `Location` and a `Content-Location` are dropped. Known limits: the key is searched as the exact bytes, so an upstream that changes it (lower case, reversed, split by other characters) is not found; the gateway does not stop an upstream that was told the key from sending it by another way. A record keeps a model name only if it matches `^[A-Za-z0-9._:/-]{1,100}$`, and of the usage only the numbers that are counted. A caller that goes away is recorded as `499`.
- **Counting:** each call is a row of `gateway_call`: time, work id or key name, upstream, model, path, status, bytes in and out, milliseconds, the usage the upstream reported. No request body, answer body, prompt or key is stored or logged. Rows are kept 30 days. A call is not added to the trace of the work item: the `seq` of a trace belongs to the worker. The row has the work id.

- **A flow names a model server as `gateway:<name>` (Plaud recap, Rod's #408 decision).** A provider row of a flow (`transcribe.N.url`, `summarize.N.url`) may be `gateway:<name>`, where `<name>` is an upstream of the runtime's `TONOMAN_OPENAI_UPSTREAMS` (letters, digits, `_`, `-`). The worker then calls `<runtime-api>/v1/llm/openai/<name>/audio/transcriptions` (or `/chat/completions`) with the **gateway token of the work item that is running** (`x-tonoman-gateway-token`), and no key of its own: the gateway holds the upstream's key, counts the call (`gateway_call`) and applies its rules. The provider has no `key_ref`. Outside a work item there is no gateway: that provider fails in plain words and the next one is tried. To move a flow from a key to the gateway: set the upstream in the runtime's config (with the `models` map if the flow's model name differs), then change `transcribe.1.url` to `gateway:<name>` and remove `transcribe.1.key_ref`.

## Usage of a model call

Each call through the Bedrock and Anthropic routes of the gateway is a row of `gateway_call` (the table of "Model servers through the gateway"): time, work id, agent and person (from the work item's payload: a turn names both, a job its agent), `upstream` (`bedrock` or `anthropic`), model (only if it looks like a model name), kind of path, status, bytes, milliseconds, and the tokens: input, output, cache read, cache write. No body, prompt or key.
- The tokens are read from the answer while it goes by (`src/v2/gateway/usage.ts`): Bedrock `invoke-with-response-stream` (AWS event stream frames; `message_start` and `message_delta` events, and `amazon-bedrock-invocationMetrics` when it is there), the Converse stream and answers (`usage` and `metadata.usage`), Anthropic server-sent events, or a JSON answer. The reader gets a copy of each chunk after it was written on. It never delays the stream or changes a byte. A frame it cannot read (a wrong length or checksum) stops the reading and keeps what was read before; the row then has the tokens of the start only, or none.
- `gateway_call` has no pool column. A report for one pool joins through the work item: `gateway_call.work_id = work.id`, and `work.pool_id`. A row of a named key has no work item.
- **Cost.** Each row with tokens also has `cost_usd`, worked out when the call is recorded with one table of prices (`src/v2/gateway/prices.ts`): the part of a model id that names the model (`claude-haiku-4-5` matches `us.anthropic.claude-haiku-4-5-20251001-v1:0`; the longest name wins) -> dollars for a million tokens (input, output, cache read, cache write). The built-in table is Anthropic's own price page (https://platform.claude.com/docs/en/about-claude/pricing), read on 2026-12-01: Fable 5, 5.1 and 5.2; Opus 4.5, 4.6, 4.7, 4.8, 5 and 5.5; Sonnet 4.5, 4.6, 5 and 5.5; Haiku 4.5 and 5.5 (global rates; a 5-minute cache write is 1.25 times the input price, a cache read 0.1, 0.05 or 0.025 times as the page says; Haiku 5.5 has a higher price when all the input of a call is over 100,000 tokens). A test pins the list of models, the values and the shape. A Bedrock regional or cross-region profile id (`us.`, `eu.`, `apac.`, `au.`, `jp.`, `ca.`; not `global.`) costs 10 percent more: the Anthropic page says so for Bedrock, and a price of `TONOMAN_PRICES` is never raised. **The AWS Bedrock price page itself could not be read on 2026-12-01 (its tables are filled in by script), so Bedrock's own numbers are NOT checked against it: verify them before the numbers are used for money.** The AWS page also says that from 2026-10-07 the cache read of Sonnet 5.5 on Bedrock is 50 percent lower than before (no number): the table keeps Anthropic's 0.10, which can only overstate. The API's `inference_geo` (US-only, 1.1 times) is not used and not counted. Mythos (limited availability) and the retired Opus 4.1 and 4 and Sonnet 4 are not in the table. `TONOMAN_PRICES` (JSON, `{"<name>": {"input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25}}`) is merged over it; a cache price that is left out is the input price; a bad value stops the start. A model with no price costs 0, the row has `price_unknown`, and the log says it once; it never blocks a call. A later change of price does not change the rows that exist.
- A call that the caller ended is `499`. A call whose answer had no usage has no token numbers (they are null, not 0).
- The Bedrock invocation metrics and the cache fields were written from the documented shapes and tests with generated frames. They are not checked against a live Bedrock answer yet.

## Budgets

A budget limits what an agent, and each person of an agent, may use through the Bedrock and Anthropic routes of the gateway, for a day and for a month (UTC), in US dollars (`unit: "usd"`, the default) or in input plus output tokens (`unit: "tokens"`). The model-server route only counts.
- **Where it is set:** in the runtime's config only: `agents[].budget` (stored in the agent's config), and a default for every agent in `TONOMAN_BUDGET_DEFAULT` (JSON, same shape; an agent's own fields win, field by field). `TONOMAN_AGENT_BUDGETS` (JSON, `{"<agent id>": budget}`) gives the budget of single agents: it wins over the agent's own config and adds no default for any other agent (a Cloud agent's config cannot carry a budget, and a test agent must not limit the others). A bad value stops the start, and the message names the agent. Shape: `{"unit": "usd", "perAgent": {"day": 5, "month": 100}, "perUser": {"day": 1, "month": 20}}`. `perUser` is what one person may use of that agent. A bad value stops the start, and the message names the agent. Nothing in a request can set, raise or reset a budget: the agent and the person come from the work item that the gateway token names, and the limits from the config.
- **What happens:** before a call goes upstream, the gateway adds up the `gateway_call` rows of the period (the cost or the tokens of the agent, and of the person when the work item names one). At or over a limit, the call is refused and nothing is sent upstream. The answer has the status `TONOMAN_BUDGET_STATUS` (default **402**) and the body of an Anthropic error: `{"type": "error", "error": {"type": "budget_exceeded", "message": "This agent has used its budget for today. It can be used again at 00:00 UTC."}}` (for a person: "You have used your budget for this month with this agent. It can be used again on 1 December, 00:00 UTC."). The message has neither the limit nor the amount spent. The refused call is a row with its status, and no tokens and no cost. A work item with no agent, or an agent with no budget, is not limited.
- **Why 402:** tested with Claude Code 2.1.332 in Bedrock mode against a fake gateway that answered each status with that body. 402: it fails after 1 s and prints `API Error: 402 <the message>`. 403, 429 and 529: Claude Code retries with growing waits (1, 1, 2, 5, 10, 20, 38 s and more), and had printed nothing after 170 s, so a turn would hang for minutes. Use another status only if you accept that.
- **Soft:** the amount spent is the sum of the rows written when calls ended, and a sum is used again for up to 5 seconds. Calls that run at the same time can pass a limit together, by the cost of those calls. A failure of the lookup lets the call through. The prices of `TONOMAN_PRICES` (and their uncertainty, see "Usage of a model call") decide what a dollar budget means.

## The tonoman command in a turn

A turn, and a skill run, that has a turn token in its harness environment (`TONOMAN_API_URL` and `TONOMAN_TOKEN`, see "The turn token") gets the `tonoman` command (`src/v2/worker/turncli.ts`). The v1 brain broker is not used.
- **What it is.** The worker writes the CLI once (the text of `cliSource` in `src/brains/cli.ts`, the one source, also used by the v1 broker) and a folder `bin/` that holds one file, the `tonoman` wrapper, which runs it with the worker's own `node`. The folder is `$TONOMAN_TOOLS_DIR` (default `/srv/tonoman/tools`) when turn users are on, otherwise `_cli` under the state root. The image needs no extra file.
- **What the turn gets.** `cli = { binDir, env }`, where `env` is exactly `TONOMAN_API_URL` and `TONOMAN_TOKEN`, checked by the same rule as the harness environment. Not the gateway token, no cloud key, no AWS name, nothing of the broker.
- **The shell.** With a `cli`, Claude Code opens Bash for `tonoman` alone: `--allowedTools Bash(tonoman:*)` with the default permission mode, as in v1 (`CLI-ONLY-THIS-COMMAND`). An agent set to a full shell keeps its full shell. With no turn token (or one that does not pass the check) the shell stays closed, as before. A run with no tools (a job, an `infer` step) never gets the command. Each run logs one line, `turn: shell tonoman|full|closed|own list|none`.
- **What it can do.** Only what the turn token allows in Tonoman Cloud's API (see "The turn token"). If the command cannot be written, the run ends with `the tonoman command could not be installed for this turn` (no path, no token).

## Tools of a turn (`tonoman plaud | calendar | meeting-recap`)

**When a tool fails.** The agent hears one fixed sentence for the **class** of the failure (`not_connected`, `vault_unreachable`, `write_refused`, `conflict`, `too_large`, `internal`; `src/toolfailure.ts`). The class comes from the error's own class, its system code or its name, never from its message text, so no address, path or secret can reach a reply. The worker log has the class, the error name and a scrubbed text marked `[sensitive-local]` (a deny list: it can miss a shape, so it is for the log only). After **three identical failures in a row** of one tool in one turn (counted for each turn token), that tool is not run again in the turn: the answer is a fixed "Stopped" text. A success, or another answer, starts the count again.

These are the worker's own tools (`src/worker/localtools.ts`), the same code as v1. In v1 the brain broker carried a call to the worker. A v2 worker has no broker, so a turn reaches them like this:
- **Where.** The worker starts one loopback server (`src/v2/worker/toolserver.ts`, `127.0.0.1`, a random port) the first time a turn needs it. The `tonoman` command sends `POST /tool/<group>/<command>` with the JSON arguments and `Authorization: Bearer <turn token>`. It finds the server in `TONOMAN_LOCAL_URL` and the groups in `TONOMAN_LOCAL_TOOLS` (display only).
- **Who may call.** The worker cannot check a turn token's signature (it has no key). A token works only while a run that holds it has been granted: when a run starts, the worker grants the token it was given with the work item, for the groups that the agent's skills bring (`localToolsOf`, read from the roster, never from the request). The agent and the person are read from the token's claims. An unknown token, one past its `exp`, or one whose runs have all ended gets `401`; a group the agent does not have gets `403`. A turn that runs its harness twice at once keeps its grant until the last run ends.
- **Limits.** Only `POST /tool/<group>/<command>`; the `Host` must be this server's loopback address (`403` otherwise); a body over 1 MB is `413`; a body that is too slow is cut off (10 s); at most 4 calls at the same time for one token (`429`); a tool that fails gives a fixed `500` text with no detail.
- **Web fetch** (`tonoman web fetch`) is the same server: the command sends `POST /web/fetch`, the group is `web`, and an agent has it when its granted tools include `web-fetch` (not from a skill). The worker opens the page itself with the guarded fetch (`src/web/fetch.ts`: public addresses only, checked on the address connected to and on each redirect) and prints it with the same function as the v1 broker (`webFetchAnswer`).
- **Credentials.** None are on the worker. See "Connections of a turn".

## Connections of a turn

A tool needs a person's connection (their Plaud, a calendar). It asks Tonoman Cloud with the turn token of the tool call that is running (`src/v2/worker/connections.ts`, `turnconnections.ts`). The worker holds no pool credential, no secret reference and no refresh token.
- `GET /v1/turn/connections?kind=plaud|google|ics` lists the logins this person may use: `{kind, alias, label, scope: "mine"|"shared", status}`. `label` is what `--login` takes. A person with no person behind the turn (`user: "-"`) is listed shared logins only, and has no `mine`.
- `POST /v1/turn/connections/:kind/:alias/access-token` answers `{accessToken, expiresAt (ms or null)}`. For Plaud it also gives `token`, the stored token set **without** its refresh token (for the old captured bearer: the bearer and the app headers). Cloud refreshes (Google, and Plaud's OAuth tokens); a login that is past its expiry answers `409 login_expired`, and the tool says the login is not connected. A login that is not there, or not this person's, is the same `404`.
- `GET /v1/turn/connections/ics/:alias/feed` answers the text of an ics calendar; the feed address stays in Cloud.
- A tenant has at most one shared Plaud login (Cloud refuses a second with a clear `409`); each person may have their own.
- A tenant has at most one shared Plaud login (Cloud refuses a second with a clear `409`); each person may have their own.
- In a v2 turn the person connects in the Hub. A chat command that saves a login in the worker would store it where Cloud cannot read it.

## The recap in the vault

Tonoman Cloud serves the vault (decision of Cloud #408): the v2 worker runs **no git** and keeps **no copy** for the recap. `tonoman meeting-recap file` files the recap through Cloud's turn vault routes, with the turn token of the tool call (`src/v2/worker/recapvault.ts`), the way Receipts files:

- **One commit** holds the page and its `Transcript.md`, with the message `Meeting recap: <title> (<stamp>)`. Each file that is already in the vault is sent with `basedOn` (the revision that was read).
- **The page is built by the v1 code**: `recapFilesFor` and `planRecapFiling` (`src/brains/skillpublish.ts`) name and build the files; the v1 brain store uses the same builder. A name held by another recording is not overwritten: this recording files beside it under its own key. A recording filed again with the same bytes is "already filed": no commit.
- **A changed vault** (409 `revision_changed`) is read and planned again **once**. A second 409 is the failure class `conflict`.
- **Who may write is Cloud's answer**: the vault must be in the person's list (`GET /v1/turn/vaults`) with mode `write` and state `active`. The worker never widens it. Failures are told by class (see "When a tool fails").
- **Which vault**: the one the skill's settings name (`brain`: a vault id or name); else the agent's second brain (the id of its roster entry is the vault's id); else the person's own personal vault. A name that the person does not reach is **not** replaced by another vault.
- **Which recordings are new** is asked of the vault too (`unpublished`): a recording is filed when a page of the journal folder (or `Meetings/`), one or two levels down, starts with its stamp and its front matter says it is this recording. A vault that cannot be read is an error, never "nothing is filed" (that would transcribe every recording again).
- v1 is unchanged: it still files through its brain store or its checkout.
- **The voice flow needs no second-brain source on v2.** The vault is chosen when the recap is filed. The roster entry of an agent carries `vaults: { read, write }`, the number of vaults granted to the agent (Cloud #496; counts only, no name and no id, archived vaults not counted). With `write: 0` the voice flow is not wired (a shared flow only: a per-person flow files each person's recap into that person's own vault, which the agent's count does not include, so it is not stopped), and the worker log (the agent's name cleaned of control characters) says `needs a vault: an owner must give <agent> one that it may write to`. An entry with no `vaults` (an older Cloud) is unknown, not zero: the flow is wired, and a missing writable vault is found at the filing, by class (`write_refused`). A count that is not a whole, sensible number is treated as unknown. The counts only choose the sentence: which vault is written still comes from `GET /v1/turn/vaults` at the filing.
- **Still on git in a v2 worker (listed, not moved here):** nothing that files a recap. The in-process recap path and the capability plane's `publishRecap` fallback file into the vault when the worker has the vault client. A v2 worker has no second-brain mirror: it never runs the sync, and the agent's context names the vaults per turn ("The context note on a v2 worker"). The recap TOOL does not use them on v2 when the worker has the vault client.

## The context note on a v2 worker

The note of a turn is made for each turn by `src/v2/worker/turnnote.ts` (`turnNote` of the turn deps), from Cloud's answers for the token of THAT turn, and nothing is kept between turns. It joins, in this order, with the text of v1 (`contextNote` and `skillsNote`, not copied):
- **Name.** The agent's display name, cleaned of control and bidi characters (it is text a tenant wrote), declared authoritative.
- **Time zone.** The organization's zone (`timezone` of the agent, UTC when none): "The organization's time zone is <zone>... If the person says they are elsewhere, use theirs." The roster and the turn routes hold NO zone of the person, so the note never says "this person is in <zone>" (v1's note does: it keeps that wording). A zone of UTC, or none, adds nothing. GAP: a zone for each person needs a field on the person in Cloud.
- **Accounts.** `GET /v1/turn/connections?kind=plaud|google|ics` for each of the three kinds (fixed in the code), asked at the start of the turn with the turn token, in parallel: the speaker's own accounts and the shared ones, as Cloud lists them (kind, alias, label, status; nothing else). Alias and label are cleaned and cut; a status that is not in a fixed list is printed as `unknown`; a connection whose kind is not the kind that was asked is dropped; at most 10 for each kind. A kind that cannot be read (an error, a timeout, no token) is named as unreadable ("do not say that none are connected for them"): the note NEVER says "no outside accounts connected" for a list it could not read, and never says "the only accounts" when one kind is missing. The log has the class only.
- **Skills.** The existing skills note (`skillsNote`), with the descriptions of the skill registry.
- **Vaults.** The block below.

The note without the vaults block and the skills stays within 1.5 KB for 5 accounts (tested). v1 builds its note at the sync and is unchanged.

**The vaults block.** A v2 worker keeps no copy of a vault and runs no second-brain sync (`secondbrain.sync` runs only in the v1 `run`). The agent learns where its knowledge is from a block that is made for each turn (`src/v2/worker/vaultnote.ts`, set as `vaultNote` by `runtime.ts`):
- **Source.** One `GET /v1/turn/vaults` with the turn token of THAT turn, started when the turn starts and awaited where the note is joined. Cloud filters the list by the speaker, so two people who speak to one agent can get two different blocks. A turn with no person (`user: "-"`) gets what the agent's own reach gives. It is never cached between turns, because access can change. The list is as of the start of the turn.
- **Text.** Each vault is a quoted label and its mode: `- "Name" (read|write)`. The note calls the names data, never instructions. Modes are advice: Cloud decides at the call, and a refusal is final. The note names `tonoman vault list | search | read` (a test checks them against the CLI's own text).
- **A vault that is not created yet** (`state: not_created`, a person's own vault until its first save) is listed like an active one, and the recap is filed into it: the first commit makes it (no file list is asked, and nothing is filed there yet). Any other state (pending, archived) is not written to.
- **A name is text a person wrote.** It is normalized (NFKC), control, format (bidi, zero width) and separator characters are removed, it is one line and at most 80 characters. A name that is empty after that, or that two vaults share, shows a short id (`[id 1a2b3c4d]`).
- **Limits.** At most 20 vaults and 2 KB (counted after cleaning), the rest as "and N more". The answer is read with a cap (256 KB, content-length and streamed). The order is fixed (the agent's own second brains first, then by name, then id), so the note is the same on every turn when nothing changed.
- **When Cloud cannot give the list** (an error, 401 or 403, a bad answer, too large, 5 s timeout that aborts the request): the turn runs without the list. The note says once that the list could not be read, and not to guess. The log has the failure class only, never a message, an address or a token.

## Per-person polls (Plaud)

The schedule's `skills-tick` item reads the agent's shared login from Cloud like a `plaud-poll` item does, but only when a recap copy is due: one Cloud read for a tick that has a recap due, none for a tick with only agenda copies and none for `agenda-tick`. If Cloud has no login, the tick still ends `done`: the poll of the copy says it could not look, and the agenda copies in the tick run.

An agent whose voice flow has `plaud_scope = per_person` is polled one person at a time. The tick (`plaud-poll`, no person: its turn token is the agent's own reach) does not read any recording. It reads the agent's roster entry and starts **one poll run for each person** with a connected per-person Plaud login (`connections`: `kind: plaud`, `scope: per_person`, `status: connected`, with an `accountId`): `plaud-poll:<agent>:<accountId>`, body `plaud-poll`, and the run's `user` is that person's Hub account uuid. runtime-api puts `user` in the run's turn token, so Tonoman Cloud's connection routes find that person's own login. The person who is told about a recording is the chat id in the agent's `principals` row with the same `accountId` and `kind: slack_user_id`; a person with no such row is not polled, and the tick's result lists them (`skipped`, with the account and "has no chat id on this agent"). A run that is still open for a person is not started twice (`alreadyRunning`). A run may name only the bodies `run-skill` and `plaud-poll`.
**Trust.** `run.user` (a string of at most 200 characters) becomes the person in the run's turn token, so only code that is trusted may build a run for `startSkillRun`: the worker's own code (`personRuns`, the poll body) and Tonoman Cloud. Nothing that a turn can call may reach it: today no route does (the `tonoman` command, the tool server and the model have none). A new route or tool that starts a run must set `user` itself and never take it from the caller.
**The login of an item.** A v2 worker keeps no Plaud login. The voice flow is wired once from the roster: a per-person flow has one account for each connected person who has a chat id on the agent (so a person with no chat id is not there); a shared flow is wired when the roster lists a connected shared Plaud login. For the length of ONE work item (a poll, or the run of one recording) the worker asks Tonoman Cloud for that item's login with the item's own turn token (`plaudCreds`: the person's own for an item with a person, the agent's shared login for any other), and the flow reads it through an overlay (`src/worker/voiceoverlay.ts`): per person, the poll's accounts are exactly that person as wired (their chat id and floor) with this login; shared, the flow's one login is this one. Two items at once do not see each other's login. If Cloud has no login for the item, the item fails with `the Plaud login of this item is not connected (reconnect it in the Hub)`. Outside an item there is no overlay: v1 reads its own files, as before.

**The schedule row is `skills-tick`.** The tick of a per-person agent also starts the poll of each person (not only a `plaud-poll` item): for each recap copy that is due, one run for each person, and the tick does not poll inline (there is no person, so no login). Its agenda copies run as before.
**A person run is flat.** The run that starts a person's poll IS the work item's input: `{agent, skill, body: "plaud-poll", user, person, notify, copy?}`. A person run never starts runs (`isPersonRun`: it has `person`, or its id is `plaud-poll:<agent>:[<copy>:]<account>`). A nested `input` (the first version) hid `person` from this check and every person run started the others again: 1,576 items in under a minute, found on a stack.
**Guards of `POST /v1/skill-runs`, independent of the check above** (`src/v2/queue/skillruns.ts`):
- **Depth.** A run that a run starts names its parent (`parent`: the work item id). The depth is the parent's plus one, read from the parent's own item in the same pool (never from the request). Depth 0, 1 and 2 are allowed; deeper is `422 too_deep`. A parent that is not an item of this pool is `422 bad_parent`.
- **Idempotency.** `run.idempotencyKey` (agent, skill, person, copy, tick minute): the same key is never started twice, also after the first run ended (`409 already_started`).
- **Cap.** At most 50 runs of one skill of one agent that are queued or running; the next is `429 too_many`, and the first refusal is logged once. The count and the insert are one step for one (pool, agent, skill) (an advisory lock), so a race cannot let more in. Migration `0017` adds the two indexes that these lookups use.
- **Which guards are hard.** The cap and the idempotency key are the hard limits: they hold whatever the caller says. The depth is advisory: it is worked out from the parent that the starter names, so a start with no parent, or one that names a top-level item, counts as depth 0 or 1 again. That is acceptable because only the worker's own code (the pool's token) can start runs, and a loop that hides its parent is still stopped by the cap and the key. A worker that is not honest is outside this check (see "Trust" above).
- **The tick key.** The key holds the minute of the tick's `scheduledAt`. A tick item with no `scheduledAt` (a hand-made one) uses the minute it runs in: the same item run again in a later minute is not deduplicated by the key (the workflow id still holds while the first run is open, and the cap holds always).
- **One person's refusal is not the tick's.** When a start is refused or fails for one person (a guard, 5xx, network), the fan-out goes on with the other people and the agenda of the same tick. The result lists `refused: [{person, why}]` with a code only (`too_many`, `too_deep`, `bad_parent`, `start_failed`), and one log line.

**Slots and the recap run (found on a stack with 2 slots).** A recap run (`run-skill`) waits for its own recap turn and holds a pool slot while it waits. If every slot is held by such a run, the turn it waits for cannot be claimed and nothing runs. The claim keeps one slot back (`claimWork`, `src/v2/queue/work.ts`): at most `slots_cap - 1` runs of that body run at once (at least 1); a turn, a poll or a tick can always take the last slot, and they end. So N people with 2 slots file their recaps one at a time, and with 3 slots two at a time. A pool with ONE slot cannot finish a recap (its run and its turn need two): `applyConfig` says so at start, and a worker has at least 2 pollers (`TONOMAN_WORKER_SLOTS` is raised to 2 if lower).
**The record of a recording is one for each person.** On a per-person agent, two people can have the same recording id. The item key of the run record then holds the person: `<recording key>:<chat id of the person who is told>` (`itemKeyOf`). The poll knows the chat id as the recap's `notify`; the recap turn's tool knows it as the speaker, and closes that record. A shared account keeps the plain key. v1 keeps the plain key too (its golden tests). The key is the person's CHAT id (not the Hub account id) on both sides on purpose, so the opener and the closer always compute the same text.
**A transcript is never another person's.** The tool's short cache of a transcript that was just made is keyed by agent, PERSON, login label and recording id (two people each have a login called "mine"; before, the second person got the first person's transcript when the recording ids were equal). The disk cache of the chunks is already in a folder for each person.

## Receipts of a turn (`tonoman receipts`)

The agent's Receipts skill names the vault it files into (`config.brain`). In a v2 turn the worker serves `POST /receipts/totals` and `POST /receipts/file` on the same loopback server (group `receipts`, only for an agent whose skills include Receipts). The worker holds no vault: it reads and writes through Tonoman Cloud's turn vault routes with the turn token, and Cloud decides who may do what.
- **Totals.** Reads `<year>/spreadsheet/deductions_ledger.csv` (`GET /v1/turn/vaults`, `.../files`, `.../files/<path>`) and prints it with the function the v1 broker uses (`totalsText`). The vault must be in the list Cloud gives for this person (else `403`); a vault that is not active is `409`; a year that is not four digits is `400` and Cloud is not asked; a missing ledger is "No ledger for <year> yet."; a ledger that could not be read is `502` and the agent is told not to give totals.
- **File** (`POST /receipts/file`). The document is the one the person sent in THIS turn: the worker makes the list of those files from the work item (`mediaPaths`, on its own disk) and the command names one by its name only (`--file lunch.jpg`). A name that is not in the list, or has a folder or a path in it, is `403`; the file must be a regular file (a link is refused), at most 20 MB, read once into memory after the check (the file that was checked is the file that is read); a wrong type or an empty file is `422`. The receipt is checked and planned with the same code as v1 (`checkReceipt`, `planReceipt`) on the vault as it is now, and written in ONE commit: the evidence as `base64` and the ledger with its new row, each based on the revision that was read. The vault must be in Cloud's list with `write` mode (else `403`; Cloud is the one that decides who may file). If Cloud answers `409 revision_changed` the vault is read and planned again once; a second `409` is "Not filed ... try again". A commit is all or nothing, so there is no recovery file. No path, token or vault text is in an answer.
- **Size.** A vault file that Cloud sends back (the ledger, or an evidence file compared with a new photo) is refused when it is larger than 25 MB decoded, measured on its base64 text before it is decoded: totals and filing answer `413` and say so (nothing is written; totals are not given).
- **A commit** holds at most 20 files and 25 MB decoded; each file is `text` or `base64` (exactly one), with the same path rule as any vault file; a stale `basedOn` is `409 revision_changed`.

## Budgets: what is counted

A per-agent budget counts the model calls of turns, skill runs, jobs, notices and vault refreshes: each of their work items carries `payload.agent`, and the gateway names the agent from it. A per-person budget counts turns only, because only a turn has `payload.user`.

## Codex and the Bedrock route (checked 2026-11-30)

**Codex cannot use the Bedrock route of the gateway as it is.** Checked with Codex CLI 0.172.0 against a fake server that logged each request, with a provider whose `base_url` was `<gateway>/v1/llm/bedrock`:
- Codex sends `POST <base_url>/responses` with an OpenAI Responses body (`model`, `stream`, `input`, `tools`, `reasoning`, `prompt_cache_key` and more). It retries a failed call five times.
- The older `wire_api = "chat"` is gone: Codex refuses the config with "`wire_api = "chat"` is no longer supported". So Codex cannot be pointed at a Chat Completions server either.
- The Bedrock route accepts only Bedrock runtime paths (`/model/<id>/invoke`, `invoke-with-response-stream`, `converse`, `converse-stream`) and signs them with the runtime's AWS credential. `/responses` there is `404 not_found`. The model-server route (`/v1/llm/openai/<name>/...`) forwards only `/audio/transcriptions`, `/chat/completions`, `/embeddings` and `/models`, so `/responses` is not forwarded there either.
- Codex's own login (`codex login`) is a ChatGPT login and is not a Bedrock credential (`D-LOGIN-IN-CHANNEL`).

So a Codex turn today uses its login, outside the gateway, and has no budget stop and no `gateway_call` row. Making Codex use Bedrock would need a new gateway route that speaks the Responses API and turns it into Bedrock calls (or a Bedrock model that offers an OpenAI-compatible Responses endpoint). That is a new feature with its own decision, and it is not planned. Until then, budgets apply to the `claude-code` harness only.

## The turn token

A turn reaches Tonoman Cloud's API (the context vaults, connections, Cloud-served tools, transcription) through the `tonoman` command line tool, or through Cloud's own MCP endpoint, which wraps the same API. Both inherit who is calling from the **turn token**. The agent never handles a credential, and the pool credential never enters a turn. A worker keeps no copy of a vault and runs no git: Cloud serves the vault (GitHub is behind it). A skill runs on the worker that has it, and reaches the platform through the API with the same token. (Design; the mint is built first, the rest follows the plan in cloud#408.)

- **Format.** `tt1.<claims>.<signature>`. `claims` is JSON in base64url, with no padding, in this order and with no spaces: `v` (1), `pool`, `agent` (the agent's guid), `user` (the person, as the channel names them; `"-"` when there is no person), `turn` (the work item id), `iat`, `exp` (whole seconds). `signature` is the base64url (no padding) HMAC-SHA256 of the text `tt1.<claims>`, exactly as sent, with the pool's **turn key**. Cloud checks the text it received and never serialises the claims again. It is the gateway token's idea: stateless, nothing stored for it.
- **The key.** The turn key is the lowercase hex (64 characters) of `HMAC-SHA256(cloud turn-key secret, "turn-key:" + poolId)`. Cloud derives it and gives it to the runtime in the enrolment answer (`turnKey`, with `pool.id`, Cloud's own id of the pool); it derives it again, from the pool that the token **claims**, to check a token. So the `pool` claim is **Cloud's pool id**, not the runtime's pool name, and the agent must be placed in that pool. runtime-api seals both values at enrolment, in `sealed_credential` (names `turn-key` and `cloud-pool`), and uses them for every token of that pool. A pool enrolled before this has neither: it needs `TONOMAN_TURN_KEY` (and then claims its own pool name) or a new enrolment. The **signing key is the 32 bytes that the hex stands for**, not the hex text. runtime-api keeps it sealed, like the pool credential. `TONOMAN_TURN_KEY` is only for a pool that has no stored key (a local stack, or a runtime enrolled before the key was stored): **the key stored at enrolment always wins**, so a stale environment key cannot break a re-enrolled runtime. The claimed pool is Cloud's when the enrolment stored it, else the runtime's pool name. A Cloud with no secret issues no key and refuses every `tt1` token.
- **Who mints it.** runtime-api, when it hands a **turn or a skill run** to a worker (where it adds the gateway token now). The worker never has the key. A skill run started for a person (`run.user`, a string of at most 200 characters: a chat id or the person's Hub account uuid; a per-person Plaud poll is one run per connected account) carries that person. A turn that no person is behind (the system started it), and a skill run with no person, carry `user: "-"`; Cloud then uses the agent's own reach, as `brain-reach-unattended` does in v1.
- **Bound to one work item.** `turn` is the id of the work item, and every call is recorded against it. The token of one turn cannot be used for another: another turn has another id, and a request that names a turn other than the token's is refused. A work item that is run again after a worker is lost keeps its id and gets a **new token** (a later `iat`); it is still that one turn. When the item reaches a final state, runtime-api calls `POST /v1/runtime/turns/:turn/end` with the pool credential; Cloud refuses that turn id until the token's `exp`, so a stale worker cannot use a token after the turn is over.
- **Lifetime.** `exp` is the turn time limit plus 5 minutes. Cloud refuses a token whose `exp - iat` is over 30 minutes, and one whose `iat` is more than a minute in the future.
- **Scope.** The pool, the agent and the person in the token, and only the **turn routes** (an explicit list, not the pool credential's `/v1/system` list): the vaults the person reaches (list, search, read, edit, write, with revision and commit), the audience of a publish, the Cloud-served tools of the agent, the agent's connections (a short-lived access token, never a refresh token or a secret), transcription (audio in, transcript out; it goes through the gateway, which counts tokens and calls: metering of audio by plan is later, a known limit), and web fetch. Never: the pool credential's routes (roster, the pool's secrets, auth state, register member, turn user, policy gate, a git token, make, index). Reach is worked out from the `user` claim at each call, never kept in the token.
- **How Cloud checks.** A bearer that starts with `tt1.` is a turn token. Cloud checks the version, the signature (in constant time), `exp` and `iat`, the list of ended turns, that `agent` is placed in `pool`, and that the route is a turn route. A turn token cannot reach a pool route, and a pool credential cannot act as a person.
- **How a turn gets it.** The worker puts two variables in the environment of the harness for that turn, and of a skill run: `TONOMAN_API_URL` (Cloud's API base, sent by runtime-api in the work item as `cloudApiUrl`) and `TONOMAN_TOKEN`. The CLI and Cloud's MCP endpoint read them. Every turn and every skill run that has a token gets both, whether or not it has tools; one with no token gets neither. The worker's own environment never holds a token, and a harness gets only the token that was made for its own turn. **The `tonoman` command in a v2 turn:** with both variables set, `tonoman vault list|pages|search|read` call Cloud's turn routes (`GET /v1/turn/vaults`, `.../vaults/:id/pages`, `.../pages/*path`, `.../search`, `GET /v1/turn/search`) with `Authorization: Bearer <token>` and print the same text as the v1 broker did; a vault is named by its name or its id; a page path with `..`, an empty part or a leading `/` is refused before any call; an address that is not http(s), or a token that is not a turn token, is refused. `vault write` sends the whole page with `PUT .../pages/*path` as `{markdown, basedOn?, message?}`: `--revision` (from `vault read`) is `basedOn`, `--note` is `message` (its first line, 200 characters), and the page comes from `--content`, `--content-file` or standard input. `vault edit` reads the page, changes the ONE place `--find` names (`--replace` or `--after`), and writes it back based on the revision it read. If the page changed in between (`409 revision_changed`), it reads again once and applies the same change; a second clash is said and nothing is saved. A vault that is read only is refused before any call. A path with a `.git` part (any case) is refused before any call. A page over 2 MB (bytes: Cloud's limit) is refused before it is sent: `vault write` reads standard input only up to that size, and `--content-file` at most one byte past it. Cloud's refusals are printed in Cloud's words (exit 1; a refused token is exit 4); a `revision_changed` answer also says the new revision. The command sends `connection: close`: on Windows an open socket made the command exit with a libuv assertion instead of its own exit code. With neither variable set, the local broker is used, as in v1.
- **Never stored, never logged.** The token is in no log line, trace, event, error message or command line, and not in the work row or the turn row. Tests scan for it.
- **What a stolen token can do.** Act as that agent for that person on turn routes, until `exp` or the end of the turn. It cannot reach another agent or a pool route. A stolen turn key can mint tokens for any person of that pool's agents: the same trust as the pool credential.

## Vault refresh (V5; Tonoman Cloud #394)
The map and the topics of a context vault (the files under `.tonoman/` and the index in the Hub) are made by the runtime, as a job, with v1's refresh code once (`src/brains/refresh.ts`). See `D-NO-CAPABILITIES-IN-THE-WORKER` in `docs/v2/decisions.md`: the worker reads the vault only through Cloud's API with a turn token.
- **The item.** Cloud queues `{kind: "vault_changed", agentId, payload: {vault}}` to the pool, after a 60 s wait per vault, one waiting item for each vault, never for an archived vault, a vault kept as it is, or a write that is only under `.tonoman/` (so a refresh does not start another). The payload is the vault's id and nothing else: no content, no token, no address. `agentId` is an agent of the pool that reaches the vault. runtime-api makes one work item `vault_refresh {vault, agent}` of it (id `vr-<item id>`); none when the agent is switched off or not in this pool, or when one for the vault is already waiting.
- **A person's own vault.** A personal vault is granted to no agent, so a refresh as the agent (`user: -`, the agent's reach) fails with `the vault is not one that this agent reaches` (found on a stack). Cloud may name the owner in the item: `payload.user`, an account id (a string of at most 200 characters). Then the work item has that `user`, the claim's token is that person's, and the person's own reach holds their own vault; the later rounds of a partial refresh keep the user. Without `user` nothing changes. HUB OWNS THE OTHER HALF: Cloud must send `user` (the owner's account id) in `vault_changed` for a personal vault.
- **The claim** of a `vault_refresh` item carries a turn token for that agent and no person (`user` is `-`) and Cloud's API address, like a turn. The token ends with the item (`POST /v1/runtime/turns/:id/end`).
- **The job** (`src/v2/worker/vaultrefresh.ts`) lists the vault's files (`GET /v1/turn/vaults/:id/files`: every file, `.order` and `.tonoman/*` too, each with `size` and `revision`, the commit that last changed it) and reads each (`.../files/<path>`, base64) into a temporary git folder. `refreshBrain` runs on that folder. The folder is deleted when the job ends, also when it fails, and a worker deletes the ones older than an hour at its start (`sweepJobDirs`): **the worker keeps no copy of a vault.** The list also says the `revision` of the whole vault, and a commit answers the new one: Cloud owns it, the worker only compares it with itself (a list with no revision is refused). A path of Cloud's list is written only if it follows **the vault path rule** (below), it is written with "create new" inside the folder, and a file and a folder of one name, or a name twice, fail the checkout in plain words with no path of this machine. The start-up sweep looks at the entries of the temp root by name and does not follow a link.
- **The vault path rule.** One rule for the path of a file in a vault, the same on Cloud's side (its `safePath`) and in the worker. A path is accepted only if all of this holds: it is not empty and at most 512 characters; it does not start with `/`; it has no backslash, no `:` (a drive or a stream) and no control character (U+0000 to U+001F, U+007F); and every part between the `/` is not empty, is not `.` or `..`, is not `.git` (any case), does not end in a dot or a space (Windows drops them), has a name before its first dot (trailing spaces ignored) that is not a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM1` to `COM9`, `LPT1` to `LPT9`, and `COM`/`LPT` followed by a superscript one, two or three (U+00B9, U+00B2, U+00B3), any case, with or without an extension: `con.txt`), and is not the 8.3 short form of `.git` (`git~1`, `git~2` and so on, any case). Its tests are `safeVaultPath` in `src/v2/worker/vaultstore.test.ts`. The reason is bring-your-own compute: a worker may run on Windows, where each of these names means something else.
- **The write** is one commit, `POST /v1/turn/vaults/:id/commit` `{message, files: [{path, text, basedOn?}]}`, only under `.tonoman/`, each existing file based on the revision it was read at. A `409 revision_changed` means the vault changed while the refresh worked: nothing is published as fresh and the job says `again: "soon"`. Another refusal is a failed refresh with a plain detail.
- **The local model** is `TONOMAN_BRAIN_REFRESH_URL` (and `TONOMAN_BRAIN_REFRESH_MODEL`) in the worker's environment, as in v1. Without it the pages are mapped and not connected by topic. A page's text goes only to that model, never to another provider.
- **The result** of the job is `{vault, publish, again?}`. `publish` is the index (`state`, `revision`, `generatedAt`, `stats`, `graph`, `detail`: titles, links and counts, never the text of a page) or `null` (an archived vault).
- **Publishing.** The worker never holds the pool credential. runtime-api publishes the index with `PUT /v1/system/brains/:id/index` (pool credential), after it checks that `vault` is the vault of the item that was claimed (a worker cannot publish for another vault), that the result has only the fields of the index (the index is rebuilt: `stats` keeps only finite numbers, at most 50; `graph` keeps only its nodes (`id`, `label`, `folder`, `stub`, `degree`) and edges (`source`, `target`, `kind`), with a limit on each text and on the number of nodes and edges, and any other key is dropped, so no text of a page can ride on a field), that it is at most 1 MiB (a larger one is dropped and Cloud keeps its last index), and that the job is `done`. A Cloud that is down does not fail the item.
- **A partial refresh** (`again: "soon"`: the model reads a batch of pages for each round) queues the vault again, once, up to 50 rounds. `again: "later"` (the local model is not there) does not: the next change of the vault queues it.

## A claim is confirmed by a heartbeat
A poll whose client is gone can still win a claim: its connection looks open to runtime-api until the close is noticed, and a write to a closed socket still succeeds. So a worker has to prove it got the item.
- A **new claim** holds the item for `CLAIM_LEASE_SECONDS` (10 s). The **first heartbeat** (or events post) extends it to the full lease (`LEASE_SECONDS`, 30 s). A worker sends its first heartbeat **at once** when it takes an item, before the handler does anything (a slow first setup, such as a turn that builds its agents from the roster, is then covered from the first moment), and then each second.
- An item whose claim got **no heartbeat** is free for another worker after the claim lease, not after the full lease. That also covers a worker that crashes right after it took an item.
- Such a lapsed claim counts as an attempt, like any lost lease. The item fails with `worker_lost` after 3 attempts in a row. A dead worker leaves at most one stale claim for each of its slots.
- If the worker's event loop is blocked from the moment it takes the item for longer than the claim lease (a long synchronous step before the heartbeat is sent), another worker may take the item. The first one then gets `409 lease_lost` on its next call and stops. Items are at-least-once.
