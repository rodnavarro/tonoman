import { describe, it, expect, vi } from "vitest";
import { Context } from "@temporalio/activity";
import { currentTurn, runInTurn, type TurnContext } from "./turncontext";

const makeCtx = (): TurnContext & { beats: unknown[]; abort(): void } => {
  const ac = new AbortController();
  const beats: unknown[] = [];
  return {
    beats,
    heartbeat: (n) => void beats.push(n),
    cancellationSignal: ac.signal,
    cancelled: new Promise<never>((_r, rej) => ac.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true })),
    abort: () => ac.abort(),
  };
};

describe("currentTurn", () => {
  it("gives the context that runInTurn set, also after an await", async () => {
    const ctx = makeCtx();
    await runInTurn(ctx, async () => {
      expect(currentTurn()).toBe(ctx);
      await new Promise((r) => setTimeout(r, 5));
      expect(currentTurn()).toBe(ctx);
    });
  });

  it("keeps two turns that run at once apart", async () => {
    const a = makeCtx();
    const b = makeCtx();
    const seen: TurnContext[] = [];
    await Promise.all([
      runInTurn(a, async () => { await new Promise((r) => setTimeout(r, 10)); seen.push(currentTurn()); }),
      runInTurn(b, async () => { seen.push(currentTurn()); }),
    ]);
    expect(seen).toEqual([b, a]);
  });

  it("the heartbeat and the cancel signal reach the turn's code", async () => {
    const ctx = makeCtx();
    await runInTurn(ctx, async () => {
      currentTurn().heartbeat("step");
      ctx.abort();
      expect(currentTurn().cancellationSignal.aborted).toBe(true);
      await expect(currentTurn().cancelled).rejects.toThrow("cancelled");
    });
    expect(ctx.beats).toEqual(["step"]);
  });

  it("outside runInTurn it is Temporal's own context, as v1 has it", () => {
    const temporal = { heartbeat: () => {}, cancellationSignal: new AbortController().signal, cancelled: new Promise<never>(() => {}) };
    const spy = vi.spyOn(Context, "current").mockReturnValue(temporal as unknown as ReturnType<typeof Context.current>);
    expect(currentTurn()).toBe(temporal);
    spy.mockRestore();
  });
});
