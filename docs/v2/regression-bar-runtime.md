# The runtime side of the v2 regression bar (Tonoman Cloud #417)

Tonoman Cloud #417 is the list of everything the book shows. This file is the part that touches the runtime (worker, runtime-api, gateway, tools, install). It says, for each box, what is proved and what is missing. Written on 1 December 2026 from the code, the PRs and the stack runs that the engine helper took part in. It is a snapshot: update a row when its proof changes.

**Status words.** *stack* = proved on a running stack (the evidence is named). *unit* = proved only by tests with fakes (fake Cloud, fake Claude). *not proved* = nothing ran. A box is done only when it is *stack*.

| # | Box | Status | Evidence | Missing step |
|---|---|---|---|---|
| 1 | A Hub chat turn answers through the gateway to Bedrock, with usage and cost | stack | #417 section C (real Bedrock turn); integration stack `tonoman-v2-eng`: two jobs, 814 and 729 tokens with costs in `gateway_call` | none for the answer. The memory across turns, the error of a retried attempt and the 30-minute timeout are Cloud #412, #413, #415 |
| 2 | A job (`POST /v1/jobs`) runs and returns a result | stack | #417 section C; `tonoman-v2-eng`: jobs `3f9dbfd8-...`, `b3051011-...` | none |
| 3 | A budget stops a job at the gateway | stack | `tonoman-v2-eng`, image with #122: job 1 ran (814 tokens), job 2 failed at once with `402 budget_exceeded`, rows 200 and 402 with `agent_id` | the bug that jobs had no agent was fixed by #122; before it, jobs were never limited |
| 4 | The Hub chat shows the message of a refused (402) turn | stack (text), not seen in Slack | shared stack, image `rod-tools-776ab6b`, 1 Dec 2026: Claude Code prints `API Error: 402 You have used your budget for today with this agent. It can be used again at 00:00 UTC.`; `work.error` holds it; the final `error` event (what the Hub chat shows) holds the gateway's sentence only (`budgetNotice`) | the Slack/Hub reply itself needs a stack with real Slack tokens (the shared stack has dummies: every reply ends `invalid_auth`) |
| 5 | Per-person budgets | stack | same window: `tools/v2-proofs/per-person-budget.sh` PASS 1-3: UBUDGETA 200 (118 tokens) then 402 twice (Claude Code retried once); UBUDGETB 200 (84 tokens); budget `{perAgent day 400, perUser day 60}` on one test agent through `TONOMAN_AGENT_BUDGETS`, no default | none |
| 6 | Codex turns use the gateway and its budget | not served | Codex 0.172.0 speaks the Responses API only; the gateway has no such route (#116) | a decision: a new gateway route, or accept that Codex turns have no budget stop |
| 7 | A job brings its own MCP servers; the connection is pinned to the checked address | stack (http) | integration: a `tools: true` job through the worker's local proxy to a container name; QA: real Claude Code 2.1.332 connects through the proxy with a dead HTTP proxy in the environment | an `https` server through the pin (needs a certificate); an idle upstream (the run's time limit ends it) |
| 8 | A turn has the `tonoman` command made from its turn token; its shell is `tonoman` only | unit + real Claude | #120, #121: QA ran real Claude Code (`Bash(tonoman:*)`: chains, `$()`, pipes refused); modes proved in a Linux container (node 22) | one turn on a stack that runs `tonoman vault list` |
| 9 | Vault pages are read and written through Cloud's vault routes | unit | the worker side (V1-V5: store, refresh, commit) is tested with a fake Cloud; Cloud's side is tested by the hub | a vault refresh on a stack against the real Cloud routes (Cloud #394, #453) |
| 10 | Plaud recap on v2 (poll, transcript, recap turn, page in the vault, notice) | stack (notice not seen) | channels' run on a fresh stack, 1 Dec 2026, runtime tip 9578969 (#141, #142, #143), budget 0.05 usd, cost 0.0332: the poll asked the vault (`GET /v1/turn/vaults` and `/files` 200), the turn's `tonoman meeting-recap file` answered `Filed ... (route unclassified)`; the stand-in git has ONE commit with the page and `Transcript.md` together; the skill record is done (attempts=1); three more ticks started no run and made no model call | the notice to Slack failed on that stack (`invalid_auth`, dummy tokens): a notice that fails after a filing leaves the record done; a real Slack is needed to see the notice. The per-person scope is not proved on a stack |
| 11 | Plaud transcription goes through the gateway's model-server route | stack | the same run: whisper through the gateway answered 200 for the recap's work item (`gateway_call`, upstream `whisper`, path `/audio/transcriptions`) | one real recording and a real Whisper (the fake was used) |
| 12 | Calendar (google and ics) in a turn | unit | #123; ics needs Cloud #471 | the same stack run as box 10 |
| 13 | Web fetch in a turn | unit | #125, #126 (guard, SIIT) | one turn on a stack that fetches a public page |
| 14 | Receipts: totals and file in a turn | unit | #127, #128, #129; the symlink case proved in a Linux container | a real vault on a stack (binary evidence plus the ledger in one commit, a second filer at the same time) |
| 15 | Chat `!connect` on a v2 worker sends people to the Hub, stores nothing | unit | #124 | one real chat message |
| 16 | A connection made in the Hub re-wires the worker on its next refresh | unit | `link.test.ts` (the config of the served entry decides the version); Cloud #467 | the same stack run as box 10 |
| 17 | Schedules of a Cloud agent appear and run | partly | #417 section C (the tick runs; rows from the roster wait for the first turn, Cloud #414) | the refresh fix on a stack |
| 18 | The pool slot cap (`pool.slots_cap`) holds with two workers | unit | #110, `claimWork` locks the pool row | two real workers at the cap on a stack |
| 19 | A killed worker's turn is claimed again by another | stack | #417 section C (attempt 2, other worker) | none |
| 20 | Gateway usage, prices and cost agree with the trace | stack | #417 section C; today's rows | the price table is from secondary sources (contract) and not checked against the price page |
| 21 | Install on a clean machine with `tonoman` (`tonomanctl`, bash and PowerShell) | unit | both drivers pass their suites (53 cases) | the clean-machine proof on WSL2 (#375), waiting for the lead's go |
| 22 | The Helm chart installs on a cluster | not proved | chart tests render the templates | one install on a cluster |
| 23 | Slack and Teams with real services | not proved | the channels are tested with fakes | real services (Cloud #378) |
| 24 | Tests that only run on Linux (the symlink case, the modes of the tools folder, the PowerShell driver on Linux) run in CI | not proved | I ran them once in a container by hand | a CI lane (or the QA container) that runs them each time |

## Boxes with no owner that I know of

1. **Codex and the gateway (box 6):** nobody has decided between a new route and "no budget stop for Codex".
2. **The Hub chat message of a refused turn (box 4):** no test or run names it.
3. **Plaud transcription through the gateway (box 11):** the route exists; moving the Plaud provider to it is configuration that nobody owns.
4. **`https` through the MCP pin (box 7):** needs a certificate on a stack.
5. **Linux-only tests in a lane that runs every time (box 24).**
6. **The Helm chart on a cluster (box 22).**
7. **Per-person budgets on a stack (box 5).**
8. **The pool slot cap with two real workers (box 18).**

## Decision for Rod: where a Cloud agent's budget comes from

Today a Cloud agent's budget cannot come from Cloud: `applyRoster` stores the served entry as the agent's config and overwrites it on each sync, and Cloud sends no `budget`. So a budget for a Cloud agent is an operator knob in the runtime's environment (`TONOMAN_AGENT_BUDGETS` for named agents, `TONOMAN_BUDGET_DEFAULT` for all). A budget set in the Hub would need only this: Cloud puts a `budget` field in the served agent entry (`{unit, perAgent: {day, month}, perUser: {day, month}}`, checked with the same rules as `parseBudget`), because the runtime already stores the whole entry and the gateway already reads `config.budget` of the agent. Per person (a different limit for one person) would need one more field keyed by the person's account; the gateway counts per person by the chat id or account in the turn's user, so that key must be the same id.

## How to prove the Plaud recap through the gateway (box 10 and box 11), on a loopback stack

Owner: whoever has a loopback book stack (QA's broad pass, or an integration slot). Not on a stack that serves real Plaud sign-ins.
1. Images: runtime-api and the workers from the runtime branch that has `feat/v2-tools` (the `gateway:<name>` provider, the item-login overlay, `TONOMAN_AGENT_BUDGETS` not needed here); Cloud from the branch that has #463 (connection routes), #467 (`connections` in the roster) and #471 (ics feed); the Plaud fake from `tools/v2-fakes/plaud-fake.mjs` with `STRICT_TOKENS=1` (`PORT=8400 HOST=<the address of the stack network's gateway> PUBLIC_URL=http://<name>:8400`, or run as a container IN the stack's network with the port unpublished; never `0.0.0.0` on a machine with a LAN: the control routes have no authentication), and `tools/v2-fakes/whisper-fake.mjs` (`PORT=8181`, bound the same way).
2. Cloud API env: `PLAUD_AUTH_URL=http://<plaud-fake>:8400/platform/oauth`, `PLAUD_TOKEN_URL=http://<plaud-fake>:8400/oauth/third-party/access-token`, `PLAUD_REFRESH_URL=<PLAUD_TOKEN_URL>/refresh`, `PLAUD_API_BASE=http://<plaud-fake>:8400`. Worker env: `PLAUD_API_BASE=http://<plaud-fake>:8400`.
2b. **The Google Calendar fake** (`tools/v2-fakes/google-calendar-fake.mjs`, `PORT=8401`; it listens on 127.0.0.1 by default, so for a stack run it with `HOST=<the address of the stack network's gateway>` (podman: `podman network inspect <net>`), or as a container IN the stack's network with the port unpublished; never `0.0.0.0` on a machine with a LAN, its control routes have no authentication): worker env `GOOGLE_CALENDAR_API_BASE=http://<google-fake>:8401/calendar/v3` (unset, the worker reads Google itself). It serves the events list (a timed meeting with an attendee, the owner and a room, a cancelled one, an untitled one, an all-day holiday and a three-day out of office; paging; 401 without a bearer) and, for Cloud's Google refresh if you point it there, `POST /token` (a refresh grant gives `fake-google-access-N`). Control: `/__add`, `/__config {pageSize}`, `/__fail {status}`, `/__reset`, `/__state`. The worker's access token still comes from Cloud (`/v1/turn/connections/google/<alias>/access-token`): connect a Google calendar for the person in the Hub on the test stack the way a test person does for Plaud, and make Cloud's Google token URL the fake's `/token` (Cloud's own setting; the fake accepts any client). Steps: `tonoman calendar list` (the person's own first), `day`, `find`; a `/__fail {status: 403}` makes the tool say the calendar could not be read (not that the day is clear).
3. runtime-api env: `TONOMAN_OPENAI_UPSTREAMS` = existing + `"whisper": {"url": "http://<whisper-fake>:8181/v1"}` + `"chat": {"url": "http://<a chat server>:11434/v1"}` (a local Ollama, model for example `gemma4:e4b-it-qat`; no cost).
4. A test agent (not an existing one): channel slack (fake), one person with a chat id and an account, the `meeting-recap` skill with an output channel, a second-brain source (the stand-in git), and the voice flow rows `plaud_scope=shared`, `transcribe.1.url=gateway:whisper`, `transcribe.1.model=whisper-1`, `summarize.1.url=gateway:chat`, `summarize.1.model=<the chat model>`, and no `key_ref`.
5. In the Hub, connect the shared Plaud login with the sign-in (it goes to the fake: the fake's authorize step redirects to `http://localhost:8199/auth/callback?code=...&state=...`; paste that address).
6. Wait for the poll (or start it: the `plaud-poll` schedule row of the agent).
7. Evidence: `gateway_call` rows for the recap's work item: upstream `whisper`, path `/audio/transcriptions`, status 200, and upstream `chat`, path `/chat/completions`; Cloud's log has `POST /v1/turn/connections/plaud/<alias>/access-token`; the worker's environment has no Plaud or whisper key; the page is in the brain; the fake Slack got the notice. Per person: the same with `plaud_scope=per_person`, two connected people with chat ids on the agent: one poll run for each (`plaud-poll:<agent>:<accountId>`), each reading its own login.

**Known limit:** transcription goes through the gateway, which meters tokens and calls. Metering of audio by plan is later (Cloud's table, PR #483, says the same).

## Still git on a v2 worker (after the recap went to the vault)

Owner: engine. Plan: a next feature, not in the first pass. The recap TOOL (`meeting-recap file`) and the poll's "which recordings are new" use Cloud's vault routes (contract, "The recap in the vault"). Of three paths that used git, two now file into the vault when the worker has the vault client (`deps.publishToVault`, set from `ctx.recapVault`; branch `feat/v2-no-git`, tests in `activities.test.ts` and `capability-plane.test.ts`):

1. DONE: the older in-process recap path (`processRecording` in `activities.ts`).
2. DONE: the capability plane's `publishRecap` fallback (`capability-plane.ts`). A skill's own brain target (`skillBrain`) still goes first; it is a v1 feature.
3. DONE (nothing to move): a v2 worker has no second-brain mirror (the sync runs only in v1). The agent's context now names the vaults the speaker may reach, per turn (contract, "The context note on a v2 worker").

**Roster vault grants (decided with the hub):** the roster entry carries `vaults: { read, write }` (counts; Cloud #496). The voice flow says `needs a vault` up front when `write` is 0 and works as before when the field is absent (an older Cloud). Not yet proved on a stack (needs Cloud #496 merged): grant, see `write 1`, revoke, see `0`.

**Context note: what v1 gave and what v2 gives (checked in code, not on a stack).**
- v1 (`contextNote`, `src/worker/secondbrain.ts`, set at the sync): about 0.3 to 1.5 KB at the start of every turn: the agent's live name (declared authoritative), the person's time zone and the rule to answer in local time, the list of connected accounts (kind, alias, status), the skills note, and, with brains on, "if it is not in the brains, say so". Without brains it also named the checkout path and told the agent to Grep and Read it. It held NO index and no page content: the agent reached content on demand.
- v2 now (`vaultnote.ts`): the vaults block only (names and modes of what the speaker may reach, how to call `tonoman vault list | search | read`). Content is reached on demand through `tonoman vault`: `list` also prints the start of each vault's `index.md`.
- **Closed (feat/v2-context-note):** v2 now builds the name, the organization's time zone, the speaker's accounts and the skills note for each turn (contract, "The context note on a v2 worker"). Still a gap: no time zone of the PERSON exists in the roster or the turn routes (Cloud field needed). Not proved on a stack.

**Per-person scope on a stack: not proved.** Steps for a later window (after QA's pass, when Rod decides): a per-person agent (`plaud_scope=per_person`) with two people who each have a chat id and their own Plaud login connected in the Hub; set the agent's budget first (`TONOMAN_AGENT_BUDGETS`, a few cents); one `skills-tick`; expect one poll run for each person (`plaud-poll:<agent>:<accountId>`), each reading its own login (Cloud log: `access-token` calls as each person), each recap filed in that person's vault, and no run for a person with no login.
