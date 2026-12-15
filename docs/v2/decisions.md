# Runtime v2: the decisions

These are the decisions behind runtime v2. Each one says what was decided, and why in a few words. The interfaces and the rules that follow from them are in `docs/v2/contract.md`. This file does not repeat them: it points to the section. The longer plan is `docs/runtime-v2-plan.md` in Tonoman Cloud.

Each decision has a name, such as `D-NO-TEMPORAL`, so that code, tests and issues can point to it.

## The shape of the runtime

**`D-COMPONENTS` — Four parts.** The runtime is `runtime-api` and `runtime-worker`, on one Postgres database (`tonoman_runtime`). The fourth part is Tonoman Cloud (the Hub and the registry), which is the only UI. The runtime has no UI. *Why:* one place to look at runs, schedules and chats, and a small runtime that is easy to run anywhere. See the contract, "Terms" and "Entry points".

**`D-NO-TEMPORAL` — A Postgres queue with leases.** Work items are rows. A worker claims one with `FOR UPDATE SKIP LOCKED`, keeps it with a heartbeat, and another worker takes it when the lease runs out (at most 3 attempts). *Why:* a turn is one atomic run of a harness, and the harness keeps its own session. Nothing is replayed, so a durable-workflow engine adds cost and no safety. This replaces the wording of `POOL-QUEUE-IS-ITS-OWN` (a task queue and a namespace for each pool): a pool is now a column on agents and on work. See the contract, "Queue rules".

**`D-PULL-ONLY` — Every call goes outward.** The worker calls runtime-api. runtime-api calls Cloud. Nothing calls into a worker or a runtime, and no runtime needs a public address. Teams reaches a runtime through Cloud, which queues the message for the runtime to pull. *Why:* a runtime behind a home router is served like one in the cluster. This replaces the wording of `POOL-IS-REACHED-OUTWARD` (a wake through the pool's own Temporal namespace). See the contract, "Hop 1" and "Hop 2".

**`D-GATEWAY-NOT-LITELLM` — The inference gateway is in runtime-api.** It forwards Claude Code to Bedrock or to an API key (`/v1/llm/...`), and to model servers, and it counts tokens and cost and enforces budgets. The real credential stays in runtime-api, so a turn's sandbox never sees it. Subscription logins (Claude, Codex) do not go through it (`D-LOGIN-IN-CHANNEL`). *Why:* one fewer service, and the numbers are in the same database as the trace. See the contract, "Model servers through the gateway", "Usage of a model call" and "Budgets".

**`D-TRACES-BUILT-IN` — The trace is stored from the harness stream.** The worker posts neutral events (prompt, reply, tool calls, skills, tokens with cache tiers, cost). runtime-api stores them per run. There are no evals, datasets or prompt management. An OTLP export may come later and is off by default. See the contract, "Runs and traces".

## Pools and workers

**`D-POOL-RULES` — The rules of a pool.**
- A pool is a column on agents and on work, not a separate system. An agent is placed on one pool.
- A worker has a credential that names its pool, and it claims only its pool's work. Two pools on one API never see each other's work.
- A pool runs at most `slots_cap` items at once, all its workers together. A claim past the cap waits and never fails.
- A worker serves one pool and runs a set number of turns at once (`slots`). Workers are set by hand: no autoscaling yet.
- Each turn runs as its own Linux user, in a temporary folder, with an allowed environment (`TONOMAN_TURN_USERS`).

See the contract, "Credentials", "Hop 1" and the `pool` table.

## Secrets and the turn

**`D-SECRETS-BY-REFERENCE` — A value is never in the roster.** A row names a reference, never a value. A reference `<secret>:<key>` is read from a mounted directory (`TONOMAN_SECRETS_DIR`). A reference `registry:...` is resolved by runtime-api through Cloud and kept in memory only. The names are checked, and a reference that cannot be read leaves that one agent out. *Why:* a secret is in one place, and a roster can be logged and compared. See the contract, "The roster has two shapes of row".

**`D-TURN-TOKEN` — A turn gets a short-lived token.** runtime-api makes a token (`tt1...`) for one turn, one agent and one person, signed with a key that Cloud gives to the pool. The worker puts it in the harness environment (`TONOMAN_API_URL` and `TONOMAN_TOKEN`). The `tonoman` command and Cloud's MCP endpoint use it, and Cloud checks its scope. The pool credential never enters a turn. The runtime tells Cloud when a turn ends, so the token stops working. See the contract, "The turn token".

**Decided by Rod on 30 November 2026 (Tonoman Cloud issue #408):**
1. `D-ONE-API` — There is one backend: Tonoman Cloud's API. The MCP endpoint and the `tonoman` command are two clients of it. An agent uses the command if it is installed, or the MCP endpoint, or calls the same endpoints.
2. `D-NO-CAPABILITIES-IN-THE-WORKER` — The capabilities (vaults, connections, Cloud tools, skills) are not coded inside the worker. The worker adds no logic of its own. It only gives the turn the agent's inherited context: the token for the agent, the person and the turn.
3. `D-BRING-YOUR-OWN-COMPUTE` — A runtime anywhere needs only outbound HTTPS to Cloud's API, and nothing inside the worker is specific to Cloud.

The vault refresh follows from these: the runtime does it as a job that uses the turn token, and the worker keeps no copy of a vault.

## What changes in Cloud's own documents

The rules `POOL-QUEUE-IS-ITS-OWN` and `POOL-IS-REACHED-OUTWARD` in `docs/definition/objects/worker-pool.md` (Tonoman Cloud) are replaced by `D-NO-TEMPORAL`, `D-PULL-ONLY` and `D-POOL-RULES` above. Cloud's own `docs/definition/decisions.md` should point to this file for the runtime and not repeat it.
