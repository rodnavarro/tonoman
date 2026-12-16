// The turn runtime of a worker, made at the first turn (so a worker that only runs jobs never loads the v1 turn
// code). This object forwards every method to the real one. A method left out here is silently missing in the
// worker: `scope` and `adopt` were, so the item's channel never reached the connector view and no Teams
// address was adopted. The test lists the keys, so a new method must be added here.
import type { TurnRuntime } from "./turns";
import type { SkillRuntime } from "./skills";

type Real = TurnRuntime & SkillRuntime & { refresh?(): Promise<void> };

export function lazyTurnRuntime(lazy: () => Promise<Real>, startSkillRun: SkillRuntime["startSkillRun"]): TurnRuntime & SkillRuntime & { refresh(): Promise<void> } {
  return {
    scope: async (channel, fn) => {
      const rt = await lazy();
      return rt.scope ? rt.scope(channel, fn) : fn();
    },
    adopt: async (a, c, r) => (await lazy()).adopt?.(a, c, r),
    admit: async (a, e, cloud) => (await lazy()).admit(a, e, cloud),
    runTurn: async (i, k) => (await lazy()).runTurn(i, k),
    postNotice: async (i) => (await lazy()).postNotice(i),
    skillActs: async () => (await lazy()).skillActs(),
    personPolls: async (a, i) => (await lazy()).personPolls?.(a, i),
    plaudLogin: async (a, p) => (await lazy()).plaudLogin?.(a, p),
    // A sign-in from the Hub's page (auth_start / auth_code items). Left out, every such item was answered "this runtime cannot sign an agent in".
    signInStart: async (a, u) => {
      const rt = await lazy();
      return rt.signInStart ? rt.signInStart(a, u) : { ok: false, reason: "this runtime cannot sign an agent in" };
    },
    signInFinish: async (a, u, s, c) => {
      const rt = await lazy();
      return rt.signInFinish ? rt.signInFinish(a, u, s, c) : { ok: false, reason: "this runtime cannot sign an agent in" };
    },
    refresh: async () => void (await (await lazy()).refresh?.()),
    startSkillRun,
  };
}
