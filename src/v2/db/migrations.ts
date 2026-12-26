// The runtime database migrations. Each entry runs once, in order, inside one
// transaction. `migrate()` takes an advisory lock, so two runtime-api instances
// can start together. Add a new entry at the end; never edit an old one.
import type { Pool } from "pg";

export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "0001_init",
    sql: `
CREATE TABLE pool (
  id text PRIMARY KEY,
  name text NOT NULL,
  slots_cap integer NOT NULL DEFAULT 4,
  token_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE worker (
  id text PRIMARY KEY,
  pool_id text NOT NULL REFERENCES pool(id),
  version text,
  slots integer NOT NULL DEFAULT 1,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE agent (
  id text PRIMARY KEY,
  pool_id text NOT NULL REFERENCES pool(id),
  config jsonb NOT NULL DEFAULT '{}',
  config_version integer NOT NULL DEFAULT 1
);
CREATE TABLE conversation (
  id text PRIMARY KEY,
  agent_id text NOT NULL,
  pool_id text NOT NULL,
  channel text,
  ready_at timestamptz,
  lease_owner text,
  lease_until timestamptz,
  open_turn_id text
);
CREATE TABLE message (
  id text PRIMARY KEY,
  conversation_id text NOT NULL,
  user_id text,
  text text NOT NULL DEFAULT '',
  media jsonb,
  from_system boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT now(),
  turn_id text
);
CREATE TABLE turn (
  id text PRIMARY KEY,
  conversation_id text NOT NULL,
  pool_id text NOT NULL,
  user_id text,
  state text NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  session_key text,
  partial text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  worker_id text
);
CREATE TABLE work (
  id text PRIMARY KEY,
  kind text NOT NULL,
  pool_id text NOT NULL,
  ref_id text,
  state text NOT NULL DEFAULT 'queued',
  lease_owner text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  cancel_requested boolean NOT NULL DEFAULT false,
  payload jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  usage jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX work_claim_idx ON work (pool_id, state, lease_until);
CREATE TABLE run_event (
  id bigserial PRIMARY KEY,
  work_id text NOT NULL,
  seq integer NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  body jsonb NOT NULL DEFAULT '{}',
  UNIQUE (work_id, seq)
);
CREATE TABLE schedule (
  id text PRIMARY KEY,
  agent_id text NOT NULL,
  pool_id text NOT NULL,
  skill text NOT NULL,
  cron text NOT NULL,
  tz text NOT NULL DEFAULT 'UTC',
  next_run_at timestamptz,
  last_work_id text,
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE skill_run (
  id text PRIMARY KEY,
  schedule_id text,
  agent_id text NOT NULL,
  skill text NOT NULL,
  state text NOT NULL DEFAULT 'queued',
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE TABLE sealed_credential (
  pool_id text NOT NULL,
  name text NOT NULL,
  sealed bytea NOT NULL,
  PRIMARY KEY (pool_id, name)
);`,
  },
  {
    id: "0002_pool_app_token",
    sql: `ALTER TABLE pool ADD COLUMN app_token_hash text;`,
  },
  {
    id: "0003_jobs",
    sql: `
ALTER TABLE work ADD COLUMN started_at timestamptz;
CREATE TABLE job (
  id text PRIMARY KEY,
  pool_id text NOT NULL,
  agent_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  work_id text NOT NULL,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pool_id, idempotency_key)
);
CREATE INDEX job_created_idx ON job (created_at);`,
  },
  {
    id: "0004_conversations",
    sql: `
-- The lease of a turn is on its work row. The conversation does not keep a second copy.
ALTER TABLE conversation DROP COLUMN lease_owner, DROP COLUMN lease_until;
ALTER TABLE conversation ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;
-- One queued turn per conversation.
CREATE UNIQUE INDEX work_one_queued_turn ON work (ref_id) WHERE kind = 'turn' AND state = 'queued';
CREATE INDEX message_unread_idx ON message (conversation_id) WHERE turn_id IS NULL;`,
  },
  {
    id: "0005_message_drew_on",
    sql: `ALTER TABLE message ADD COLUMN drew_on jsonb;`,
  },
  {
    id: "0006_skill_runs",
    sql: `
-- What a schedule's tick runs: the body (skills-tick, agenda-tick, drops-poll, plaud-poll) is \`skill\`; this is its input.
ALTER TABLE schedule ADD COLUMN input jsonb;
-- A run of a Skill has a workflow id. One run per id while it is queued or running.
CREATE UNIQUE INDEX work_one_open_skill_run ON work ((payload->>'workflowId'))
  WHERE kind = 'skill_run' AND state IN ('queued','running') AND payload->>'workflowId' IS NOT NULL;`,
  },
  {
    id: "0007_cloud_link",
    sql: `
-- Where the push to Cloud stopped, per pool (docs/v2/contract.md, "Hop 2"): the last run_event id and the last run time sent.
CREATE TABLE cloud_cursor (
  pool_id text NOT NULL REFERENCES pool(id) ON DELETE CASCADE,
  name text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (pool_id, name)
);`,
  },
  {
    id: "0009_agent_source",
    sql: `
-- Where an agent came from: 'file' (the standalone config file) or 'cloud' (the roster that sync pulls). The roster
-- disables only 'cloud' agents that it no longer names. A disabled agent takes no job and is not in the worker roster.
ALTER TABLE agent ADD COLUMN source text NOT NULL DEFAULT 'file';
ALTER TABLE agent ADD COLUMN enabled boolean NOT NULL DEFAULT true;`,
  },
  {
    id: "0010_channel_ref",
    sql: `
-- How to address a reply on the channel (for Teams, the conversation reference of the inbound activity).
ALTER TABLE conversation ADD COLUMN channel_ref jsonb;`,
  },
  {
    id: "0011_skill_run_index_per_pool",
    sql: `
-- A workflow id is chosen by the caller, so it is only unique inside its pool. Another pool must not be able to
-- block a run by choosing the same id.
DROP INDEX work_one_open_skill_run;
CREATE UNIQUE INDEX work_one_open_skill_run ON work (pool_id, (payload->>'workflowId'))
  WHERE kind = 'skill_run' AND state IN ('queued','running') AND payload->>'workflowId' IS NOT NULL;`,
  },
  {
    id: "0012_skill_record",
    sql: `
-- The durable record of one item of one Skill (v1 kept it in Cloud's registry). \`run-skill\` reads it to skip an item
-- that is done or given up, and the agent's file tool closes it. It belongs to a pool: every query names the pool.
CREATE TABLE skill_record (
  pool_id text NOT NULL REFERENCES pool(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  skill text NOT NULL,
  instance text NOT NULL DEFAULT '',
  item_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('running','done','failed')),
  attempts int NOT NULL DEFAULT 1,
  version int,
  trigger text,
  requested_by text,
  for_user text,
  error text,
  result jsonb,
  opened_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pool_id, agent_id, skill, instance, item_key)
);`,
  },
  {
    id: "0013_gateway_call",
    sql: `
-- One row for each call through the model-server route of the gateway. Its shape only: no body, no prompt, no key.
CREATE TABLE gateway_call (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL,
  work_id text,
  key_name text,
  upstream text NOT NULL,
  model text,
  path text NOT NULL,
  status integer NOT NULL,
  bytes_in bigint NOT NULL,
  bytes_out bigint NOT NULL,
  ms integer NOT NULL,
  usage jsonb
);
CREATE INDEX gateway_call_work_idx ON gateway_call (work_id) WHERE work_id IS NOT NULL;
CREATE INDEX gateway_call_at_idx ON gateway_call (at);`,
  },
  {
    id: "0014_gateway_call_usage",
    sql: `
-- Who and how many tokens, for the calls of a model (Bedrock, Anthropic). A person is a name from the work item, not a credential.
ALTER TABLE gateway_call
  ADD COLUMN agent_id text,
  ADD COLUMN user_id text,
  ADD COLUMN input_tokens bigint,
  ADD COLUMN output_tokens bigint,
  ADD COLUMN cache_read_tokens bigint,
  ADD COLUMN cache_write_tokens bigint;
CREATE INDEX gateway_call_agent_idx ON gateway_call (agent_id, at) WHERE agent_id IS NOT NULL;`,
  },
  {
    id: "0015_gateway_call_cost",
    sql: `
-- The cost of a call in US dollars, worked out when it was recorded (a later change of price does not change it). price_unknown: the model had no price, so the cost is 0.
ALTER TABLE gateway_call ADD COLUMN cost_usd numeric(16,8), ADD COLUMN price_unknown boolean;`,
  },
  {
    id: "0016_job_secret",
    sql: `
-- The headers of the MCP servers that a job brings (credentials of the app's own servers): sealed with the runtime's seal key, one row for each job that has servers.
-- The row goes when the job ends, and with the job.
CREATE TABLE job_secret (
  job_id text PRIMARY KEY REFERENCES job(id) ON DELETE CASCADE,
  sealed bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);`,
  },
  {
    id: "0017_skill_run_guard_idx",
    sql: `
-- The two lookups that every start of a skill run makes (queue/skillruns.ts): the idempotency key of the run (any state), and the open runs of one skill of one agent.
CREATE INDEX work_skillrun_key_idx ON work (pool_id, (payload->>'idempotencyKey')) WHERE kind = 'skill_run' AND payload->>'idempotencyKey' IS NOT NULL;
CREATE INDEX work_skillrun_open_idx ON work (pool_id, (payload->>'agent'), (payload->>'skill')) WHERE kind = 'skill_run' AND state IN ('queued','running');`,
  },
  {
    id: "0018_pool_roster_version",
    sql: `
-- The version of a pool's roster is ONE counter on the pool row. It goes up by 1 for every change of an agent of the pool, in the SAME transaction as the change (a trigger: every writer of the table is covered, a
-- rolled-back change leaves it alone). The sum of the agents' counters that it replaces fell when an agent moved to another pool, and could then equal a number a worker held. It starts at that sum, so the
-- workers keep their 304 until the next change.
ALTER TABLE pool ADD COLUMN roster_version integer NOT NULL DEFAULT 0;
UPDATE pool SET roster_version = coalesce((SELECT sum(config_version) FROM agent WHERE agent.pool_id = pool.id), 0);
CREATE FUNCTION agent_bumps_roster_version() RETURNS trigger AS $fn$
BEGIN
  -- The pool rows of a change are locked FIRST, in ONE order (by id), then raised: two opposite moves at once (one agent p1 -> p2, another p2 -> p1) would else lock the rows in opposite orders and deadlock.
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM pool WHERE id = OLD.pool_id FOR NO KEY UPDATE;
    UPDATE pool SET roster_version = roster_version + 1 WHERE id = OLD.pool_id;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM pool WHERE id = NEW.pool_id FOR NO KEY UPDATE;
    UPDATE pool SET roster_version = roster_version + 1 WHERE id = NEW.pool_id;
    RETURN NEW;
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM pool WHERE id IN (OLD.pool_id, NEW.pool_id) ORDER BY id FOR NO KEY UPDATE;
  UPDATE pool SET roster_version = roster_version + 1 WHERE id = NEW.pool_id;
  IF OLD.pool_id IS DISTINCT FROM NEW.pool_id THEN
    UPDATE pool SET roster_version = roster_version + 1 WHERE id = OLD.pool_id;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;
-- AFTER (a BEFORE trigger fires for an upsert that then changes nothing, and would raise the version). The explicit lock is FOR NO KEY UPDATE, the lock that UPDATE pool SET roster_version takes anyway: it does not conflict
-- with the KEY SHARE lock that the foreign key of agent.pool_id holds on the pool row (a FOR UPDATE did, and two opposite moves at once deadlocked even in a fixed order).
CREATE TRIGGER agent_roster_version AFTER INSERT OR UPDATE OR DELETE ON agent FOR EACH ROW EXECUTE FUNCTION agent_bumps_roster_version();`,
  },
  {
    id: "0019_run_event_txid",
    sql: `
-- The push of events to Cloud follows the TRANSACTIONS that wrote them, not the ids: an id is taken when a statement runs, a transaction commits later, and a transaction that wrote an earlier id may commit after
-- one that wrote a later id (a cursor on ids then passes the earlier row and loses it). Every new row records the id of the transaction that wrote it (xid8, 64 bits, never reused); the push takes the
-- rows of the transactions that are all finished (older than the oldest running one, pg_snapshot_xmin) and moves a cursor over transaction ids. Old rows have no transaction id (NULL): they were pushed by the id cursor.
ALTER TABLE run_event ADD COLUMN txid xid8;
ALTER TABLE run_event ALTER COLUMN txid SET DEFAULT pg_current_xact_id();
CREATE INDEX run_event_txid_idx ON run_event (txid) WHERE txid IS NOT NULL;`,
  },
  {
    id: "0020_message_channel",
    sql: `
-- The channel a message itself came through. A conversation has ONE channel (the first one), and messages of other channels can join it (a Hub message in a Teams conversation).
-- The caller identity of a turn (Cloud #574, #576) follows the channel of the messages of the turn, not of the conversation. Old rows have none (NULL): they never give an identity.
ALTER TABLE message ADD COLUMN channel text;`,
  },
];

/** Runs the migrations that have not run yet. Safe to call from several processes. */
export async function migrate(pool: Pool): Promise<string[]> {
  const c = await pool.connect();
  const ran: string[] = [];
  try {
    await c.query("SELECT pg_advisory_lock(7236001)");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migration (id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await c.query("SELECT id FROM schema_migration")).rows.map((r) => r.id as string));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await c.query("BEGIN");
      try {
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migration (id) VALUES ($1)", [m.id]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
      ran.push(m.id);
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(7236001)").catch(() => {});
    c.release();
  }
  return ran;
}
