// The turn key and the Cloud pool id of a pool (docs/v2/contract.md, "Turn tokens"). Cloud gives both in its enrolment answer; runtime-api seals them next to the pool credential
// (table `sealed_credential`, names `turn-key` and `cloud-pool`). A turn token names the CLOUD pool: Cloud derives the key from the claimed pool and checks the agent is placed in it.
import type { Pool } from "pg";
import { unseal } from "./seal";

export const TURN_KEY_NAME = "turn-key";
export const CLOUD_POOL_NAME = "cloud-pool";

export class TurnKeys {
  constructor(private db: Pool, private o: { sealKey: string | undefined; log?: (l: string) => void }) {}

  /** The key and the pool id for a token of this runtime pool. Nothing when the pool has no stored key. */
  async of(runtimePoolId: string): Promise<{ key: string; pool: string } | undefined> {
    try {
      const rows = (await this.db.query("SELECT name, sealed FROM sealed_credential WHERE pool_id = $1 AND name = ANY($2)", [runtimePoolId, [TURN_KEY_NAME, CLOUD_POOL_NAME]])).rows as { name: string; sealed: Buffer }[];
      const get = (n: string) => {
        const r = rows.find((x) => x.name === n);
        return r ? unseal(r.sealed, this.o.sealKey) : undefined;
      };
      const key = get(TURN_KEY_NAME);
      if (!key || !/^[0-9a-f]{64}$/.test(key)) return undefined;
      return { key, pool: get(CLOUD_POOL_NAME) || runtimePoolId };
    } catch (e) {
      this.o.log?.(`turn keys: ${(e as Error).name}`);
      return undefined;
    }
  }
}
