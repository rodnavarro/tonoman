// What a turn's code needs from the thing that runs it (docs/v2/contract.md, "Seam 1").
//
// The turn code (`activities.ts`) asked Temporal's `Context.current()` for three things only: a
// heartbeat, a cancel signal and a promise that rejects on cancel. This module names those three.
// In v1, Temporal gives them. In v2, the worker sets them with `runInTurn`. So the same turn code
// runs under both, and v1 does not change.
import { AsyncLocalStorage } from "node:async_hooks";
import { Context } from "@temporalio/activity";

export interface TurnContext {
  heartbeat(note?: unknown): void;
  readonly cancellationSignal: AbortSignal;
  /** Rejects when the signal aborts. */
  readonly cancelled: Promise<never>;
  /** The id of the v2 work item this turn runs for. Only the v2 worker sets it; v1 never does. */
  readonly workId?: string;
  /** The recorder of that work item's events. A channel (the Hub connector) emits its replies here, so they share one `seq` with the trace. */
  readonly events?: { emit(kind: "reply", body: Record<string, unknown>): void };
}

const store = new AsyncLocalStorage<TurnContext>();

/** The context of the turn that is running. Outside `runInTurn` it is Temporal's own context (v1). */
export function currentTurn(): TurnContext {
  return store.getStore() ?? Context.current();
}

/** Runs `fn` with `ctx` as the current turn. The v2 worker wraps each turn in this. */
export function runInTurn<T>(ctx: TurnContext, fn: () => Promise<T>): Promise<T> {
  return store.run(ctx, fn);
}
