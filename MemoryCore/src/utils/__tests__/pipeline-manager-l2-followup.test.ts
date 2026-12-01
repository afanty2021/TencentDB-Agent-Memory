/**
 * standalone MemoryPipelineManager 的 L2 续排 / 退避钉（2026-11-29 L2 chunking，
 * 步骤 2 / D4）。service 模式的对应面在 pipeline-worker + StatefulPipelineManager
 * （步骤 3）。
 *
 * 契约：
 *   ① runner 报 hasMore → 用 drainDelaySeconds 续排（替换 maxInterval），L3 照常触发；
 *   ② runner 报 held → 用 heldRetryDelayMs 排退避；零进展的 held 轮不触发 L3，
 *      有进展（前面的块已消费）照常触发；
 *   ③ hooks.onCursorAdvanced 把每块游标同步进内存 session state——runner 中途抛错
 *      也不丢已记账的块，下一轮从记账处续跑；
 *   ④ 退避 timer 不被 L1 事件提前（L1 来新数据对一个失败块没有帮助，只会再烧一次
 *      调用）；drain timer 可以被提前；
 *   ⑤ drain / held-retry 到点即跑，不受「会话已冷」检查约束（那是 maxInterval 的）；
 *   ⑥ 关停 flush：drain timer 照冲，held-retry timer 取消（不在关停时重试失败块）；
 *   ⑦ maxInterval 续约只提前不推后（2026-11-30 评审）：L2 任务执行期间落进的
 *      L1 事件排下的更早 timer，不被完成时的续约覆盖成 maxInterval；无 pending
 *      时照常排 maxInterval 兜底。
 *
 * 假时钟驱动；直接调私有 runL2（public 入口要经 L1 idle → L2Delay 链，与本钉无关）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryPipelineManager } from "../pipeline-manager.js";
import type { L2RunHooks, L2Runner } from "../pipeline-manager.js";
import type { PipelineSessionState } from "../checkpoint.js";

const KEY = "profile:team:t1|agent:a1|session:s1";
const START = Date.parse("2026-11-29T10:00:00.000Z");
const C1 = "2026-11-20T07:19:00.000Z";
const C2 = "2026-11-20T07:39:00.000Z";

type Internals = {
  runL2(sessionKey: string): Promise<void>;
  advanceL2Timer(sessionKey: string): void;
  _doFlush(): Promise<void>;
  sessionTimers: Map<string, { l2Schedule: { scheduledTime: number; pending: boolean } }>;
  sessionStates: Map<string, PipelineSessionState>;
  l2Queue: { onIdle(): Promise<void> };
  l3Queue: { onIdle(): Promise<void> };
};
const internals = (m: MemoryPipelineManager) => m as unknown as Internals;

function state(patch: Partial<PipelineSessionState> = {}): PipelineSessionState {
  return {
    conversation_count: 0,
    last_extraction_time: "",
    last_extraction_updated_time: "",
    last_active_time: START,
    l2_pending_l1_count: 0,
    warmup_threshold: 0,
    l2_last_extraction_time: "",
    ...patch,
  };
}

function harness(runner: L2Runner, l2: { drainDelaySeconds: number; delayAfterL1Seconds?: number; minIntervalSeconds?: number }, session = state()) {
  const manager = new MemoryPipelineManager({
    everyNConversations: 5,
    enableWarmup: false,
    l1: { idleTimeoutSeconds: 600 },
    l2: {
      delayAfterL1Seconds: l2.delayAfterL1Seconds ?? 90,
      minIntervalSeconds: l2.minIntervalSeconds ?? 900,
      maxIntervalSeconds: 3600,
      sessionActiveWindowHours: 1,
      drainDelaySeconds: l2.drainDelaySeconds,
    },
  });
  manager.setL2Runner(runner);
  const l3 = vi.fn(async () => undefined);
  manager.setL3Runner(l3);
  const persisted: Array<Record<string, PipelineSessionState>> = [];
  manager.setPersister(async (states) => {
    persisted.push(structuredClone(states));
  });
  manager.start({ [KEY]: session });
  return { manager, l3, persisted, t: internals(manager) };
}

const timerOf = (h: ReturnType<typeof harness>) => h.t.sessionTimers.get(KEY)!.l2Schedule;

async function settle(h: ReturnType<typeof harness>) {
  await h.t.l3Queue.onIdle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("MemoryPipelineManager.runL2 — drain and held-retry scheduling", () => {
  it("hasMore arms the drain timer (drainDelaySeconds, not maxInterval), mirrors each chunk into the session state and triggers L3", async () => {
    const runner = vi.fn(async (_key: string, _cursor?: string, hooks?: L2RunHooks) => {
      hooks?.onCursorAdvanced?.(C1);
      hooks?.onCursorAdvanced?.(C2);
      return { latestCursor: C2, hasMore: true, processed: 40 };
    });
    const h = harness(runner, { drainDelaySeconds: 7 });

    await h.t.runL2(KEY);
    await settle(h);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(timerOf(h).pending).toBe(true);
    expect(timerOf(h).scheduledTime).toBe(START + 7_000);
    expect(h.t.sessionStates.get(KEY)!.last_extraction_updated_time).toBe(C2);
    expect(h.persisted.at(-1)?.[KEY]?.last_extraction_updated_time).toBe(C2);
    expect(h.l3).toHaveBeenCalledTimes(1);
  });

  it("a held chunk with zero progress arms the backoff timer, keeps the cursor and does NOT trigger L3", async () => {
    const runner = vi.fn(async (_key: string, _cursor?: string) => ({ held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 0 }));
    const h = harness(runner, { drainDelaySeconds: 7 }, state({ last_extraction_updated_time: C1 }));

    await h.t.runL2(KEY);
    await settle(h);

    expect(runner.mock.calls[0]?.[1]).toBe(C1);
    expect(timerOf(h).pending).toBe(true);
    expect(timerOf(h).scheduledTime).toBe(START + 60_000);
    expect(h.t.sessionStates.get(KEY)!.last_extraction_updated_time).toBe(C1);
    expect(h.l3).not.toHaveBeenCalled();
  });

  it("a zero-progress held round leaves l2_last_extraction_time alone (the legacy cursor fallback must not read a fresh wall clock)", async () => {
    const held = harness(vi.fn(async (_key: string, _cursor?: string) => ({ held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 0 })), { drainDelaySeconds: 7 });
    await held.t.runL2(KEY);
    expect(held.t.sessionStates.get(KEY)!.l2_last_extraction_time).toBe("");
    expect(held.persisted.at(-1)?.[KEY]?.l2_last_extraction_time).toBe("");

    // A chunk consumed before the hold is an extraction → stamped.
    const progressed = harness(vi.fn(async (_key: string, _cursor?: string, hooks?: L2RunHooks) => {
      hooks?.onCursorAdvanced?.(C1);
      return { latestCursor: C1, held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 20 };
    }), { drainDelaySeconds: 7 });
    await progressed.t.runL2(KEY);
    expect(progressed.t.sessionStates.get(KEY)!.l2_last_extraction_time).not.toBe("");
  });

  it("a held chunk after a consumed one keeps the consumed chunk's cursor and still triggers L3", async () => {
    const runner = vi.fn(async (_key: string, _cursor?: string, hooks?: L2RunHooks) => {
      hooks?.onCursorAdvanced?.(C1);
      return { latestCursor: C1, held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 20 };
    });
    const h = harness(runner, { drainDelaySeconds: 7 });

    await h.t.runL2(KEY);
    await settle(h);

    expect(h.t.sessionStates.get(KEY)!.last_extraction_updated_time).toBe(C1);
    expect(h.persisted.at(-1)?.[KEY]?.last_extraction_updated_time).toBe(C1);
    expect(timerOf(h).scheduledTime).toBe(START + 60_000);
    expect(h.l3).toHaveBeenCalledTimes(1);
  });

  it("a runner that throws after consuming a chunk keeps the booked cursor: the next run resumes from it", async () => {
    const seen: Array<string | undefined> = [];
    const runner = vi.fn(async (_key: string, cursor?: string, hooks?: L2RunHooks) => {
      seen.push(cursor);
      if (seen.length === 1) {
        hooks?.onCursorAdvanced?.(C1);
        throw new Error("cursor store write failed");
      }
      return { skipped: true };
    });
    const h = harness(runner, { drainDelaySeconds: 7 });

    await h.t.runL2(KEY);
    expect(h.t.sessionStates.get(KEY)!.last_extraction_updated_time).toBe(C1);

    await h.t.runL2(KEY);
    expect(seen).toEqual([undefined, C1]);
  });

  it("an L1 event never pulls a held-retry timer earlier — but does pull a drain timer", async () => {
    const held = harness(vi.fn(async () => ({ held: true, holdCount: 3, heldRetryDelayMs: 900_000, processed: 0 })), {
      drainDelaySeconds: 600, delayAfterL1Seconds: 5, minIntervalSeconds: 0,
    });
    await held.t.runL2(KEY);
    expect(timerOf(held).scheduledTime).toBe(START + 900_000);

    vi.setSystemTime(START + 100_000);
    held.t.advanceL2Timer(KEY);
    expect(timerOf(held).scheduledTime).toBe(START + 900_000);

    vi.setSystemTime(START);
    const drain = harness(vi.fn(async () => ({ latestCursor: C1, hasMore: true, processed: 20 })), {
      drainDelaySeconds: 600, delayAfterL1Seconds: 5, minIntervalSeconds: 0,
    });
    await drain.t.runL2(KEY);
    expect(timerOf(drain).scheduledTime).toBe(START + 600_000);

    vi.setSystemTime(START + 100_000);
    drain.t.advanceL2Timer(KEY);
    expect(timerOf(drain).scheduledTime).toBe(START + 105_000);
  });

  it("the drain timer fires for a cold session too and the follow-up run reads the booked cursor", async () => {
    const runner = vi.fn(async (_key: string, _cursor?: string, hooks?: L2RunHooks) => {
      if (runner.mock.calls.length === 1) {
        hooks?.onCursorAdvanced?.(C1);
        return { latestCursor: C1, hasMore: true, processed: 20 };
      }
      return { latestCursor: C2, hasMore: false, processed: 8 };
    });
    // Inactive for 10 h with a 1 h active window: "cold" for the periodic trigger.
    const h = harness(runner, { drainDelaySeconds: 7 }, state({ last_active_time: START - 10 * 3600_000 }));

    await h.t.runL2(KEY);
    await settle(h);
    expect(timerOf(h).scheduledTime).toBe(START + 7_000);

    await vi.advanceTimersByTimeAsync(7_000);
    await h.t.l2Queue.onIdle();
    await settle(h);

    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[1]).toBe(C1);
    // Backlog drained: the periodic maxInterval timer takes over.
    expect(timerOf(h).scheduledTime).toBe(START + 7_000 + 3_600_000);
    expect(h.l3).toHaveBeenCalledTimes(2);
  });

  it("shutdown flush drains a pending backlog but cancels a pending held-retry", async () => {
    const drainRunner = vi.fn(async () => (drainRunner.mock.calls.length === 1 ? { latestCursor: C1, hasMore: true, processed: 20 } : { skipped: true }));
    const drain = harness(drainRunner, { drainDelaySeconds: 7 });
    await drain.t.runL2(KEY);
    await drain.t._doFlush();
    await drain.t.l2Queue.onIdle();
    expect(drainRunner).toHaveBeenCalledTimes(2);

    const heldRunner = vi.fn(async () => ({ held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 0 }));
    const held = harness(heldRunner, { drainDelaySeconds: 7 });
    await held.t.runL2(KEY);
    await held.t._doFlush();
    await held.t.l2Queue.onIdle();
    expect(heldRunner).toHaveBeenCalledTimes(1);
    expect(timerOf(held).pending).toBe(false);
  });

  it("drainDelaySeconds is optional (60 s default) and a non-positive value is clamped to it", () => {
    const mk = (l2: Record<string, number>) => new MemoryPipelineManager({
      everyNConversations: 5, enableWarmup: false, l1: { idleTimeoutSeconds: 600 },
      l2: { delayAfterL1Seconds: 90, minIntervalSeconds: 900, maxIntervalSeconds: 3600, sessionActiveWindowHours: 1, ...l2 },
    }) as unknown as { l2DrainDelayMs: number };
    expect(mk({}).l2DrainDelayMs).toBe(60_000);
    expect(mk({ drainDelaySeconds: 0 }).l2DrainDelayMs).toBe(60_000);
    expect(mk({ drainDelaySeconds: 5 }).l2DrainDelayMs).toBe(5_000);
  });

  it("the maxInterval renewal keeps an L1 completion that landed mid-run (only-earlier), and a quiet renewal still arms the backstop", async () => {
    const runner = vi.fn(async () => ({ latestCursor: C1, processed: 20 }));
    const h = harness(runner, { drainDelaySeconds: 7, delayAfterL1Seconds: 5, minIntervalSeconds: 0 });

    // Mid-run: an L1 completion arms the ordinary delay-after-L1 follow-up for
    // records the running L2 task never read.
    h.t.advanceL2Timer(KEY);
    expect(timerOf(h).scheduledTime).toBe(START + 5_000);

    // The L2 run then completes: renewing maxInterval must not push those
    // fresh records out to up-to-an-hour-later.
    await h.t.runL2(KEY);
    await settle(h);
    expect(timerOf(h).scheduledTime).toBe(START + 5_000);

    // The kept timer fires into a normal run, and the quiet renewal after it
    // arms the plain maxInterval backstop.
    await vi.advanceTimersByTimeAsync(5_000);
    await h.t.l2Queue.onIdle();
    await settle(h);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(timerOf(h).scheduledTime).toBe(START + 5_000 + 3_600_000);
  });
});
