// `deps.skillRun` of a v2 worker: the record of one item of one Skill lives in runtime-api, in the worker's pool
// (docs/v2/contract.md, "Skill records"). v1 keeps it in Cloud's registry. The shape is the same.
// BEST-EFFORT, as in v1: a record that fails to write never stops a recording, and a status that cannot be read
// says "no record" (go ahead), so a blip can only let an item run again, never block it.
import type { ApiClient } from "./client";

type Result = { summary: string; links?: { label: string; url: string }[] };

export function runtimeSkillRun(client: Pick<ApiClient, "openSkillRecord" | "closeSkillRecord" | "skillRecordStatus">, log: (s: string) => void = () => {}) {
  /** The first copy of a Skill has the Skill's own name as its instance. The record keeps that as "no instance". */
  const inst = (skill: string, instance?: string): string | undefined => (instance && instance !== skill ? instance : undefined);
  return {
    open: async (agent: string, skill: string, itemKey: string, version: number, o?: { trigger?: string; requestedBy?: string; forUser?: string; instance?: string }): Promise<void> => {
      try {
        await client.openSkillRecord({ agent, skill, itemKey, version, instance: inst(skill, o?.instance), trigger: o?.trigger, requestedBy: o?.requestedBy, forUser: o?.forUser });
      } catch (e) {
        log(`${agent} skill record open ${skill}/${itemKey} failed: ${String(e)}`);
      }
    },
    close: async (agent: string, skill: string, itemKey: string, status: "done" | "failed", error?: string, result?: Result, instance?: string): Promise<void> => {
      try {
        await client.closeSkillRecord({
          agent, skill, itemKey, status, error, instance: inst(skill, instance),
          ...(result?.summary ? { result: { summary: result.summary.slice(0, 2000), ...(result.links?.length ? { links: result.links } : {}) } } : {}),
        });
      } catch (e) {
        log(`${agent} skill record close ${skill}/${itemKey} failed: ${String(e)}`);
      }
    },
    status: async (agent: string, skill: string, itemKey: string, instance?: string): Promise<{ status: "running" | "done" | "failed"; attempts: number } | undefined> => {
      try {
        return await client.skillRecordStatus({ agent, skill, itemKey, instance: inst(skill, instance) });
      } catch (e) {
        log(`${agent} skill record status ${skill}/${itemKey} failed: ${String(e)}`);
        return undefined;
      }
    },
  };
}
