// When a turn or a skill run reaches a final state, runtime-api tells Cloud (`POST /v1/runtime/turns/:turn/end`, the pool credential), so Cloud refuses the
// turn token of that work item until it expires (docs/v2/contract.md, "The turn token"). The call never changes the answer to the worker: a Cloud that is
// down only means the token lives until its `exp`, at most the turn time limit plus 5 minutes.
import type { Pool } from "pg";
import { CloudClient } from "./client";
import { unseal } from "./seal";

export class TurnEnds {
  private said = new Set<string>();
  constructor(private readonly db: Pool, private readonly o: { sealKey?: string; cloudUrl: string; fetchFn?: typeof fetch; log?: (s: string) => void }) {}

  /** Tells Cloud that this work item of this pool has ended. Never throws. */
  async end(poolId: string, workId: string): Promise<void> {
    try {
      const sealed = (await this.db.query("SELECT sealed FROM sealed_credential WHERE pool_id = $1 AND name = 'cloud'", [poolId])).rows[0]?.sealed as Buffer | undefined;
      if (!sealed) return; // a pool with no Cloud credential has no token that Cloud would check
      await new CloudClient(this.o.cloudUrl, unseal(sealed, this.o.sealKey), this.o.fetchFn).endTurn(workId);
    } catch (e) {
      const line = `turn end: Cloud did not take the end of a turn (${(e as Error).name})`;
      if (!this.said.has(line)) {
        this.said.add(line);
        this.o.log?.(line);
      }
    }
  }
}
