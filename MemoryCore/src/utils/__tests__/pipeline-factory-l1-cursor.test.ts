/**
 * L1 游标守卫钉（2026-11-28 LKEAP 限速丢档战役；2026-11-29 评审 F5/F2 补钉）。
 *
 * 契约：pipeline-factory 的 L1 runner 在**任一 group 抽取失败**
 * （extractL1Memories 返回 success:false）时，**不得**调用
 * checkpoint.markL1ExtractionComplete —— 该调用单调推进游标，而下一轮 L0
 * 查询是 `> cursor` 严格推进，游标越过失败批次 = 该批对话的 L1 档案永久丢失。
 * 守卫落在此处而非 l1-extractor 的 throw（实测否决，见
 * l1-extractor-llmerror.test.ts 头注）。
 *
 * held 轮（2026-11-29 F2）的四件事一并钉住：
 *   ① 不透传 hasMore / hasFullBacklog（满积压 + 双挂曾是 200ms 紧循环）；
 *   ② 返回 held:true + 退避时长，由 service 模式 executor 排 L1_retry；
 *   ③ checkpoint 记 hold 计数，超过 L1_HOLD_POLICY.maxHolds 后显式放弃
 *      （推进游标 + ERROR + 指标），不无限扣住会话；
 *   ④ 毒丸（不可重试）失败立即放弃；可重试失败按计数走。
 *
 * mock：extractL1Memories / memory-prompt resolver / CheckpointManager 类 / reporter。
 * 真跑 runner 闭包的 L0 拉取 → group 循环 → 守卫判定 → 游标推进路径。
 */
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { markCalls, holdCalls, extractStub, metricCalls, runnerStates } = vi.hoisted(() => ({
  markCalls: [] as Array<{ sessionKey: string; totalStored: number; maxRecordedAtMs?: number; lastSceneName?: string }>,
  holdCalls: [] as Array<{ sessionKey: string; stored: number }>,
  extractStub: vi.fn(),
  metricCalls: [] as Array<{ event: string; data: Record<string, unknown> }>,
  runnerStates: {} as Record<string, { last_l1_cursor: number; last_scene_name: string; l1_hold_count: number }>,
}));

vi.mock("../../core/record/l1-extractor.js", () => ({
  extractL1Memories: extractStub,
}));

vi.mock("../../core/memory-prompt/resolver.js", () => ({
  resolveMemoryPrompts: async () => new Map(),
  memoryPromptResolveKey: () => "l1",
}));

vi.mock("../../core/report/reporter.js", () => ({
  report: (event: string, data: Record<string, unknown>) => {
    metricCalls.push({ event, data });
  },
}));

vi.mock("../checkpoint.js", () => ({
  CheckpointManager: class {
    async read(): Promise<Record<string, unknown>> {
      return {};
    }
    getRunnerState(_cp: Record<string, unknown>, sessionKey: string) {
      if (!runnerStates[sessionKey]) {
        runnerStates[sessionKey] = { last_l1_cursor: 0, last_scene_name: "", l1_hold_count: 0 };
      }
      return runnerStates[sessionKey];
    }
    async markL1ExtractionComplete(
      sessionKey: string,
      totalStored: number,
      maxRecordedAtMs?: number,
      lastSceneName?: string,
    ): Promise<void> {
      markCalls.push({ sessionKey, totalStored, maxRecordedAtMs, lastSceneName });
      runnerStates[sessionKey].l1_hold_count = 0;
    }
    async recordL1Hold(sessionKey: string, stored: number): Promise<number> {
      holdCalls.push({ sessionKey, stored });
      runnerStates[sessionKey].l1_hold_count += 1;
      return runnerStates[sessionKey].l1_hold_count;
    }
  },
}));

import { createL1Runner } from "../pipeline-factory.js";
import { L1_HOLD_POLICY } from "../l1-hold-policy.js";
import { parseConfig } from "../../config.js";
import type { IMemoryStore } from "../../core/store/types.js";

const BASE_MS = 1_700_000_000_000;
const DEFAULT_BACKOFF = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 30 * 60_000, 60 * 60_000];

function group(sessionId: string, n: number, startMs = BASE_MS) {
  return {
    sessionId,
    teamId: "t1",
    taskId: "tk1",
    userId: "u1",
    agentId: "a1",
    messages: Array.from({ length: n }, (_, i) => ({
      id: `${sessionId}-m${i}`,
      role: "user",
      content: "hello, this is a plain teaching question long enough to pass the L1 quality gate",
      timestamp: startMs + i * 1000,
      recordedAtMs: startMs + i * 1000,
    })),
  };
}

function makeStore(groups: Array<ReturnType<typeof group>>) {
  return { isDegraded: () => false, queryL0GroupedBySessionId: async () => groups } as unknown as IMemoryStore;
}

function makeRunner(groups: Array<ReturnType<typeof group>>, getInstanceId?: () => string | undefined) {
  const lines = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
  const runner = createL1Runner({
    pluginDataDir: path.join(os.tmpdir(), "tdai-l1-guard"),
    cfg: parseConfig({}),
    openclawConfig: undefined,
    vectorStore: makeStore(groups),
    embeddingService: undefined,
    logger: {
      debug: (m: string) => lines.debug.push(m),
      info: (m: string) => lines.info.push(m),
      warn: (m: string) => lines.warn.push(m),
      error: (m: string) => lines.error.push(m),
    },
    getInstanceId,
    // Runner entry gate requires a config or an llmRunner; the actual LLM call
    // happens inside the mocked extractL1Memories.
    llmRunner: { run: async () => "unused" },
  });
  return { runner, lines };
}

const fail = (kind = "rate_limit", retryable = true) => ({
  success: false,
  extractedCount: 0,
  storedCount: 0,
  records: [],
  sceneNames: [],
  failure: { retryable, kind },
});
const ok = (scene: string, stored = 1) => ({
  success: true,
  extractedCount: stored,
  storedCount: stored,
  records: [],
  sceneNames: [scene],
  lastSceneName: scene,
});

beforeEach(() => {
  markCalls.length = 0;
  holdCalls.length = 0;
  metricCalls.length = 0;
  extractStub.mockReset();
  for (const k of Object.keys(runnerStates)) delete runnerStates[k];
  L1_HOLD_POLICY.backoffMs = [...DEFAULT_BACKOFF];
  L1_HOLD_POLICY.maxHolds = 29;
});

describe("pipeline-factory L1 cursor guard", () => {
  it("failed group → checkpoint cursor NOT advanced, round reported as held with no backlog drain", async () => {
    extractStub.mockResolvedValue(fail());
    const { runner, lines } = makeRunner([group("s1", 1)]);

    const result = await runner({ sessionKey: "sess-guard-fail" });

    expect(result.processedCount).toBe(1);
    expect(markCalls).toHaveLength(0);
    expect(result.held).toBe(true);
    expect(result.abandoned).toBeUndefined();
    expect(result.hasMore).toBe(false);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.holdCount).toBe(1);
    expect(result.heldRetryDelayMs).toBe(60_000);
    expect(holdCalls).toEqual([{ sessionKey: "sess-guard-fail", stored: 0 }]);
    // The held WARN is the ops handle: counts + cursor + hold streak (review k2).
    const heldWarn = lines.warn.find((l) => l.includes("L1 incomplete for session sess-guard-fail"));
    expect(heldWarn).toBeDefined();
    expect(heldWarn).toContain("cursor NOT advanced");
    expect(heldWarn).toContain("failed=1/1");
    expect(heldWarn).toContain("kinds=rate_limit");
    expect(heldWarn).toContain("hold=1/29");
    expect(lines.error).toHaveLength(0);
  });

  it("all groups succeed → cursor advanced exactly once, to the batch's max recordedAt (positive control)", async () => {
    extractStub.mockResolvedValue(ok("scene-1"));
    const { runner } = makeRunner([group("s1", 3, BASE_MS)]);

    const result = await runner({ sessionKey: "sess-guard-ok" });

    expect(result.storedCount).toBe(1);
    expect(result.held).toBeUndefined();
    expect(holdCalls).toHaveLength(0);
    expect(markCalls).toHaveLength(1);
    expect(markCalls[0]).toEqual({
      sessionKey: "sess-guard-ok",
      totalStored: 1,
      maxRecordedAtMs: BASE_MS + 2_000,
      lastSceneName: "scene-1",
    });
  });

  it("multi-group: first group fails, later group succeeds → still held; the later group IS attempted and counted", async () => {
    extractStub
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(ok("scene-B"));
    const { runner } = makeRunner([group("sA", 1, BASE_MS), group("sB", 1, BASE_MS + 5000)]);

    const result = await runner({ sessionKey: "sess-partial-1" });

    expect(extractStub).toHaveBeenCalledTimes(2);
    expect(markCalls).toHaveLength(0);
    expect(result.held).toBe(true);
    expect(result.storedCount).toBe(1);
    expect(result.profileScopes).toHaveLength(1);
    expect(result.profileScopes[0]).toContain("sB");
    expect(holdCalls).toEqual([{ sessionKey: "sess-partial-1", stored: 1 }]);
  });

  it("multi-group: first group succeeds, last group fails → still held (a failing group anywhere holds)", async () => {
    extractStub
      .mockResolvedValueOnce(ok("scene-A"))
      .mockResolvedValueOnce(fail());
    const { runner } = makeRunner([group("sA", 1, BASE_MS), group("sB", 1, BASE_MS + 5000)]);

    const result = await runner({ sessionKey: "sess-partial-2" });

    expect(markCalls).toHaveLength(0);
    expect(result.held).toBe(true);
    expect(result.storedCount).toBe(1);
    expect(result.profileScopes[0]).toContain("sA");
  });

  it("held round with a full backlog → backlog flags are NOT passed through (no hot-loop drain)", async () => {
    extractStub.mockResolvedValue(fail());
    // 20 rows = L1_BATCH_QUERY: a success would report hasFullBacklog=true.
    const { runner } = makeRunner([group("s1", 20)]);

    const result = await runner({ sessionKey: "sess-full" });

    expect(result.processedCount).toBeGreaterThanOrEqual(10);
    expect(result.held).toBe(true);
    expect(result.hasFullBacklog).toBe(false);
    expect(result.hasMore).toBe(false);
  });

  it("legit empty extraction (success, nothing stored) still advances the cursor", async () => {
    extractStub.mockResolvedValue(ok("scene-x", 0));
    const { runner } = makeRunner([group("s1", 2)]);

    const result = await runner({ sessionKey: "sess-empty" });

    expect(result.held).toBeUndefined();
    expect(result.storedCount).toBe(0);
    expect(holdCalls).toHaveLength(0);
    expect(markCalls).toHaveLength(1);
    expect(markCalls[0]).toMatchObject({ sessionKey: "sess-empty", totalStored: 0, maxRecordedAtMs: BASE_MS + 1000 });
  });

  it("retry delay follows the backoff table by hold count (last entry repeats)", async () => {
    extractStub.mockResolvedValue(fail());
    const { runner } = makeRunner([group("s1", 1)]);
    const table = DEFAULT_BACKOFF;

    for (let hold = 1; hold <= table.length + 2; hold++) {
      markCalls.length = 0;
      holdCalls.length = 0;
      const r = await runner({ sessionKey: "sess-backoff" });
      const expected = table[Math.min(hold, table.length) - 1];
      expect(r.held).toBe(true);
      expect(r.holdCount).toBe(hold);
      expect(r.heldRetryDelayMs).toBe(expected);
    }
  });

  it("maxHolds held rounds are allowed; the round that would be hold #(maxHolds+1) is ABANDONED: cursor advanced + ERROR + metric", async () => {
    L1_HOLD_POLICY.maxHolds = 3;
    extractStub.mockResolvedValue(fail());
    const { runner, lines } = makeRunner([group("s1", 2)], () => "inst-1");

    const r1 = await runner({ sessionKey: "sess-cap" });
    const r2 = await runner({ sessionKey: "sess-cap" });
    const r3 = await runner({ sessionKey: "sess-cap" });
    expect([r1.held, r2.held, r3.held]).toEqual([true, true, true]);
    expect([r1.holdCount, r2.holdCount, r3.holdCount]).toEqual([1, 2, 3]);
    expect(markCalls).toHaveLength(0);

    const r4 = await runner({ sessionKey: "sess-cap" });
    expect(r4.held).toBeUndefined();
    expect(r4.abandoned).toBe(true);
    expect(r4.abandonReason).toBe("hold_cap_exceeded");
    expect(markCalls).toHaveLength(1);
    expect(markCalls[0]).toMatchObject({ sessionKey: "sess-cap", totalStored: 0, maxRecordedAtMs: BASE_MS + 1000 });
    expect(holdCalls).toHaveLength(3);
    expect(lines.error.some((l) => l.includes("L1 batch ABANDONED for session sess-cap") && l.includes("hold_cap_exceeded"))).toBe(true);
    expect(metricCalls.map((m) => m.event)).toContain("l1_batch_abandoned");
    expect(metricCalls.find((m) => m.event === "l1_batch_abandoned")?.data).toMatchObject({
      sessionKey: "sess-cap",
      reason: "hold_cap_exceeded",
      heldRounds: 3,
    });
  });

  it("poison (non-retryable) failure → abandoned at once, even on the first round", async () => {
    extractStub.mockResolvedValue(fail("content_filter", false));
    const { runner, lines } = makeRunner([group("s1", 1)], () => "inst-1");

    const result = await runner({ sessionKey: "sess-poison" });

    expect(result.held).toBeUndefined();
    expect(result.abandoned).toBe(true);
    expect(result.abandonReason).toBe("non_retryable");
    expect(holdCalls).toHaveLength(0);
    expect(markCalls).toHaveLength(1);
    expect(lines.error.some((l) => l.includes("ABANDONED") && l.includes("non_retryable") && l.includes("content_filter"))).toBe(true);
  });

  it("poison in one group + retryable in another → held (the retryable group may succeed next time)", async () => {
    extractStub
      .mockResolvedValueOnce(fail("content_filter", false))
      .mockResolvedValueOnce(fail("server_error", true));
    const { runner } = makeRunner([group("sA", 1, BASE_MS), group("sB", 1, BASE_MS + 5000)]);

    const result = await runner({ sessionKey: "sess-mixed" });

    expect(result.held).toBe(true);
    expect(result.abandoned).toBeUndefined();
    expect(markCalls).toHaveLength(0);
  });

  it("a held round that stored something credits it to the checkpoint counters without moving the cursor", async () => {
    extractStub
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(ok("scene-B", 2));
    const { runner } = makeRunner([group("sA", 1, BASE_MS), group("sB", 1, BASE_MS + 5000)]);

    await runner({ sessionKey: "sess-credit" });

    expect(holdCalls).toEqual([{ sessionKey: "sess-credit", stored: 2 }]);
    expect(markCalls).toHaveLength(0);
  });

  it("after a held streak, a successful round advances the cursor and ends the streak", async () => {
    extractStub.mockResolvedValueOnce(fail()).mockResolvedValue(ok("scene-ok"));
    const { runner } = makeRunner([group("s1", 1)]);

    await runner({ sessionKey: "sess-recover" });
    const result = await runner({ sessionKey: "sess-recover" });

    expect(result.held).toBeUndefined();
    expect(markCalls).toHaveLength(1);
    expect(runnerStates["sess-recover"].l1_hold_count).toBe(0);
  });
});
