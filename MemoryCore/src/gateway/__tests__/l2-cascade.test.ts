/**
 * service 模式 L2 级联钉（2026-11-29 L2 chunking，步骤 3 / D4）。
 *
 * 链路取 live 同款的调度面：LocalStateBackend + PipelineWorker + cascadeSchedule；
 * executor 用替身——它只做 executeL2 在真代码里做的事：把 runL2WithStore 的结果
 * 以 task 标记（_l2Held / _l2RetryDelayMs / _l2HasMore / _l2Processed / _l2Skipped）
 * 交给 cascadeSchedule。真 executor + 真 runner + mock LLM 的全链在
 * l2-chunk-drain.test.ts。
 *
 * 契约：
 *   ① hasMore → onL2FollowUp(drain)：续排 timer（不是 maxInterval），L3 照常入队；
 *   ② held 零进展 → onL2FollowUp(held-retry, 退避时长)，不入队 L3，状态记下
 *      l2_hold_until（退避期间 L1 完成不提前 L2）与 l2_pending_l1_count=1；
 *   ③ held 之前有块已消费 → 退避 timer 照排，L3 也照常入队；
 *   ④ 普通完成 → 照旧 onL2Complete，不排 follow-up，l2_hold_until 清零；
 *   ⑤ 没注入 onL2FollowUp（其它宿主）→ held/hasMore 回落到 onL2Complete，
 *      积压不会失去兜底 timer；
 *   ⑥ skipped → 不排 timer、不入队 L3，但 l2_hold_until 清零；
 *   ⑦ 零进展的 held 轮不盖 l2_last_extraction_time 章——会话还没有记录游标时，
 *      executeL2 的 legacy 回落会把它当游标读，墙上时钟一盖积压即被永久搁浅
 *      （live 同款 harness l2-chunk-drain 实锤）。
 */
import { describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../../core/state/local-backend.js";
import type { TaskPayload } from "../../core/state/types.js";
import { PipelineWorker, type TaskExecutor } from "../../services/pipeline-worker.js";

const S = "profile:team:t1|agent:a1|session:s1";
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(10);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

type Flags = { _l2Held?: boolean; _l2RetryDelayMs?: number; _l2HasMore?: boolean; _l2Processed?: number; _l2Skipped?: boolean };

async function runL2(
  flags: Flags,
  hooks: { followUp?: boolean; drainMs?: number } = {},
  seed?: (backend: LocalStateBackend) => Promise<void>,
) {
  const backend = new LocalStateBackend();
  if (seed) await seed(backend);
  const l3 = vi.fn(async () => undefined);
  const executor: TaskExecutor = {
    executeL1: async () => undefined,
    executeL2: async (task: TaskPayload) => {
      // executeL2 in server.ts copies runL2WithStore's outcome onto the task.
      await sleep(0);
      Object.assign(task, flags);
    },
    executeL3: l3,
  };
  const onL2FollowUp = vi.fn(async () => undefined);
  const onL2Complete = vi.fn(async () => undefined);
  const worker = new PipelineWorker(backend, executor, {
    pollIntervalMs: 5,
    concurrency: 2,
    lockTtlMs: 600_000,
    pendingStaleMs: 900_000,
    l2DrainDelayMs: hooks.drainMs ?? 7_000,
    ...(hooks.followUp === false ? {} : { onL2FollowUp }),
    onL2Complete,
  }, quiet);
  await worker.start();
  await backend.enqueueTask({
    id: `L2-${Date.now()}`, type: "L2", instanceId: "default", sessionId: S, teamId: "t1", agentId: "a1",
    priority: 1, createdAt: Date.now(), data: { instanceId: "default", teamId: "t1", agentId: "a1" },
  });
  await waitFor(() => worker.getMetrics().tasksCompleted >= 1, 10_000, "L2 task completed");
  // Let the cascaded L3 (if any) be picked up and executed.
  await sleep(400);
  const state = await backend.getSessionState("default", S, "t1", "a1");
  const depth = await backend.getQueueDepth();
  await worker.stop();
  await backend.destroy();
  return { onL2FollowUp, onL2Complete, l3, state, depth };
}

describe("PipelineWorker.cascadeSchedule — L2 follow-up", () => {
  it("hasMore → onL2FollowUp(drain, l2DrainDelayMs) instead of maxInterval; L3 enqueued", async () => {
    const r = await runL2({ _l2HasMore: true, _l2Processed: 60 });
    expect(r.onL2FollowUp.mock.calls).toEqual([[S, "default", 7_000, "drain", "t1", "a1"]]);
    expect(r.onL2Complete).not.toHaveBeenCalled();
    expect(r.l3).toHaveBeenCalledTimes(1);
    expect(r.state).toMatchObject({ l2_hold_until: 0, l2_pending_l1_count: 0 });
    expect(r.depth).toEqual({ high: 0, low: 0 });
  });

  it("held with zero progress → backoff follow-up, NO L3, hold recorded on the session", async () => {
    const before = Date.now();
    const r = await runL2({ _l2Held: true, _l2RetryDelayMs: 300_000, _l2Processed: 0 });
    expect(r.onL2FollowUp.mock.calls).toEqual([[S, "default", 300_000, "held-retry", "t1", "a1"]]);
    expect(r.onL2Complete).not.toHaveBeenCalled();
    expect(r.l3).not.toHaveBeenCalled();
    expect(r.state!.l2_hold_until).toBeGreaterThanOrEqual(before + 300_000);
    expect(r.state!.l2_pending_l1_count).toBe(1);
    expect(r.depth).toEqual({ high: 0, low: 0 });
  });

  it("held after a consumed chunk → backoff follow-up AND L3 (something was produced)", async () => {
    const r = await runL2({ _l2Held: true, _l2RetryDelayMs: 60_000, _l2Processed: 20 });
    expect(r.onL2FollowUp.mock.calls).toEqual([[S, "default", 60_000, "held-retry", "t1", "a1"]]);
    expect(r.l3).toHaveBeenCalledTimes(1);
  });

  it("a zero-progress held round does NOT stamp l2_last_extraction_time — the legacy cursor fallback would read it as 'everything consumed'", async () => {
    // Found by the live-like harness (l2-chunk-drain.test.ts): the first L2 run of
    // a session is held, cascade stamps the wall clock, the retry reads it as the
    // cursor, finds zero eligible records and the backlog is orphaned for good.
    const held = await runL2({ _l2Held: true, _l2RetryDelayMs: 60_000, _l2Processed: 0 });
    expect(held.state!.l2_last_extraction_time).toBeFalsy();

    // Something was extracted (a chunk before the hold, or a plain run) → stamped.
    const progressed = await runL2({ _l2Held: true, _l2RetryDelayMs: 60_000, _l2Processed: 20 });
    expect(progressed.state!.l2_last_extraction_time).toBeTruthy();
    const plain = await runL2({ _l2Processed: 20 });
    expect(plain.state!.l2_last_extraction_time).toBeTruthy();
    // Pre-chunking runners (no flags) keep the old behaviour.
    const legacy = await runL2({});
    expect(legacy.state!.l2_last_extraction_time).toBeTruthy();
  });

  it("a held result without a delay falls back to the 60 s default", async () => {
    const r = await runL2({ _l2Held: true, _l2Processed: 0 });
    expect(r.onL2FollowUp.mock.calls).toEqual([[S, "default", 60_000, "held-retry", "t1", "a1"]]);
  });

  it("plain completion → onL2Complete as before, no follow-up, hold cleared", async () => {
    const r = await runL2({ _l2Processed: 20 });
    expect(r.onL2FollowUp).not.toHaveBeenCalled();
    expect(r.onL2Complete.mock.calls).toEqual([[S, "default", "t1", "a1"]]);
    expect(r.l3).toHaveBeenCalledTimes(1);
    expect(r.state).toMatchObject({ l2_hold_until: 0 });
  });

  it("without an injected onL2FollowUp a held / hasMore run still gets the maxInterval fallback", async () => {
    const held = await runL2({ _l2Held: true, _l2RetryDelayMs: 60_000, _l2Processed: 0 }, { followUp: false });
    expect(held.onL2Complete.mock.calls).toEqual([[S, "default", "t1", "a1"]]);
    expect(held.l3).not.toHaveBeenCalled();

    const more = await runL2({ _l2HasMore: true, _l2Processed: 60 }, { followUp: false });
    expect(more.onL2Complete.mock.calls).toEqual([[S, "default", "t1", "a1"]]);
    expect(more.l3).toHaveBeenCalledTimes(1);
  });

  it("skipped → no timer, no L3, and a stale hold is cleared", async () => {
    const r = await runL2({ _l2Skipped: true }, {}, async (backend) => {
      await backend.updateSessionState("default", S, { l2_hold_until: Date.now() + 60_000 }, "t1", "a1");
    });
    expect(r.onL2FollowUp).not.toHaveBeenCalled();
    expect(r.onL2Complete).not.toHaveBeenCalled();
    expect(r.l3).not.toHaveBeenCalled();
    expect(r.state).toMatchObject({ l2_hold_until: 0 });
  });

  it("dead-letter clears a stale l2_hold_until — its retry timer is gone, a stale hold would block advanceL2TimerAfterL1 until it expired", async () => {
    const backend = new LocalStateBackend();
    await backend.updateSessionState("default", S, { l2_hold_until: Date.now() + 600_000 }, "t1", "a1");
    const executor: TaskExecutor = {
      executeL1: async () => undefined,
      executeL2: async () => {
        throw new Error("retries exhausted downstream");
      },
      executeL3: async () => undefined,
    };
    const worker = new PipelineWorker(backend, executor, {
      pollIntervalMs: 5,
      concurrency: 1,
      lockTtlMs: 600_000,
      pendingStaleMs: 900_000,
      maxRetries: 0,
      l2DrainDelayMs: 7_000,
    }, quiet);
    await worker.start();
    await backend.enqueueTask({
      id: `L2-${Date.now()}`, type: "L2", instanceId: "default", sessionId: S, teamId: "t1", agentId: "a1",
      priority: 1, createdAt: Date.now(), data: { instanceId: "default", teamId: "t1", agentId: "a1" },
    });
    await waitFor(() => worker.getMetrics().tasksDeadLettered >= 1, 10_000, "task dead-lettered");
    const state = await backend.getSessionState("default", S, "t1", "a1");
    expect(state).toMatchObject({ l2_hold_until: 0 });
    await worker.stop();
    await backend.destroy();
  });
});
