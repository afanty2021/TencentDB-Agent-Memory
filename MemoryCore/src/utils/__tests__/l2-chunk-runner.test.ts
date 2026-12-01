/**
 * L2 分块 runner 钉（2026-11-29 L2 chunking，步骤 2）。
 *
 * 背景：session …094d1579 的 128 条 L1 记录被一次性喂进一个工具调用 LLM 轮
 * （≈31k prompt tokens），单轮跑不完、四次尝试零消费。契约：
 *   ① runner 先切块（前 N 条 + 同 updatedAt 边界对齐），块内再按隔离域分组；
 *      每块一个全新 SceneExtractor 上下文；
 *   ② 每块成功立即把记录时间戳游标记账（L2CursorStore.advance），durable 写
 *      之后才触发 hooks.onCursorAdvanced 镜像——记账失败整轮 reject；
 *   ③ 单任务最多 l2MaxChunksPerRun 块，剩的报 hasMore，下一轮从记账游标续上
 *      （零重复、零丢失）；
 *   ④ 失败块 held：游标停在上一块末尾、hold 记在块起始游标上、不透传 hasMore；
 *      连续到 maxHolds 或「无可写」到 noChangeMaxHolds 即弃块（游标越过 +
 *      ERROR + l2_chunk_abandoned 指标）；不可重试（毒丸）立即弃；
 *   ⑤ 游标是记录时间戳：L2 运行期间 L1 新写的记录下一轮必被捞到。
 *
 * mock：SceneExtractor（脚本化 extract）/ l1-reader（模拟 ORDER BY updated_time
 * ASC + `updated_time > cursor`）/ prompt resolver / reporter。真跑 runner 闭包
 * 的读记录 → 切块 → 分组 → 抽取 → 记账/hold/弃块路径；计数器走真实临时目录
 * 的 CheckpointManager。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { extractScript, extractCalls, extractorOpts, metricCalls, queryCalls, store, events } = vi.hoisted(() => ({
  extractScript: [] as Array<(memories: Array<{ id?: string }>) => Record<string, unknown>>,
  extractCalls: [] as Array<Array<string | undefined>>,
  extractorOpts: [] as Array<Record<string, unknown>>,
  metricCalls: [] as Array<{ event: string; data: Record<string, unknown> }>,
  queryCalls: [] as Array<{ updatedAfter?: string }>,
  store: {
    records: [] as Array<{ id: string; content: string; createdAt: string; updatedAt: string; teamId?: string; userId?: string; agentId?: string; sessionId?: string }>,
  },
  events: [] as string[],
}));

vi.mock("../../core/scene/scene-extractor.js", () => ({
  SceneExtractor: class {
    constructor(opts: Record<string, unknown>) {
      extractorOpts.push(opts);
    }
    async extract(memories: Array<{ id?: string }>) {
      extractCalls.push(memories.map((m) => m.id));
      const step = extractScript.shift();
      if (!step) throw new Error("extract script exhausted");
      return step(memories);
    }
  },
}));

vi.mock("../../core/record/l1-reader.js", () => ({
  queryMemoryRecords: async (_store: unknown, filter: { updatedAfter?: string }) => {
    queryCalls.push(filter);
    // Mirror the SQLite read the runner relies on: store order, strictly past the cursor.
    return store.records.filter((r) => !filter.updatedAfter || r.updatedAt > filter.updatedAfter);
  },
}));

vi.mock("../../core/memory-prompt/resolver.js", () => ({
  resolveMemoryPrompts: async () => new Map(),
  memoryPromptResolveKey: () => "l2",
}));

vi.mock("../../core/report/reporter.js", () => ({
  report: (event: string, data: Record<string, unknown>) => {
    metricCalls.push({ event, data });
  },
}));

import { createL2Runner } from "../pipeline-factory.js";
import { L2_HOLD_POLICY } from "../l2-chunk-policy.js";
import type { L2CursorStore } from "../l2-chunk-policy.js";
import type { L2RunnerResult } from "../pipeline-manager.js";
import { parseConfig } from "../../config.js";
import type { IMemoryStore } from "../../core/store/types.js";

const SESSION = "profile:team:t1|agent:a1|session:20261025_172801_094d1579";
const BASE_MS = Date.parse("2026-11-20T07:00:00.000Z");
const at = (i: number) => new Date(BASE_MS + i * 60_000).toISOString();
const ids = (call: Array<string | undefined>) => call.filter(Boolean) as string[];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => `r${from + k}`);

function record(i: number, overrides: Partial<(typeof store.records)[number]> = {}) {
  return {
    id: `r${i}`,
    content: `content ${i}`,
    createdAt: at(i),
    updatedAt: at(i),
    teamId: "t1",
    userId: "u1",
    agentId: "a1",
    sessionId: "20261025_172801_094d1579",
    ...overrides,
  };
}

function seed(n: number) {
  store.records = Array.from({ length: n }, (_, i) => record(i));
}

const ok = (memories: Array<{ id?: string }>) => ({ memoriesProcessed: memories.length, success: true });
const noChange = (memories: Array<{ id?: string }>) => ({ memoriesProcessed: memories.length, success: true, noFileChanges: true });
const fail = () => ({ memoriesProcessed: 0, success: false, error: "upstream 429", failure: { retryable: true, kind: "rate_limit" } });
const poison = () => ({ memoriesProcessed: 0, success: false, error: "content management", failure: { retryable: false, kind: "content_filter" } });

function makeCursorStore(opts: { holdStreak?: () => number; advanceFails?: boolean } = {}) {
  const advances: Array<[string, string]> = [];
  const holds: Array<[string, string]> = [];
  let streak = 0;
  let streakCursor: string | null = null;
  const cursorStore: L2CursorStore = {
    advance: async (key, cursor) => {
      if (opts.advanceFails) throw new Error("disk full");
      advances.push([key, cursor]);
      events.push(`advance:${cursor}`);
      streak = 0;
      streakCursor = null;
    },
    hold: async (key, cursor) => {
      holds.push([key, cursor]);
      if (opts.holdStreak) return opts.holdStreak();
      if (streakCursor !== cursor) {
        streakCursor = cursor;
        streak = 1;
      } else {
        streak += 1;
      }
      return streak;
    },
  };
  return { cursorStore, advances, holds };
}

function makeRunner(cursorStore: L2CursorStore, cfgOverrides: Record<string, unknown> = {}, personaOverrides: Record<string, unknown> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-l2-chunk-"));
  const lines = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
  const runner = createL2Runner({
    pluginDataDir: dataDir,
    cfg: parseConfig({ pipeline: { l2MaxRecordsPerChunk: 20, l2MaxChunksPerRun: 3, ...cfgOverrides }, persona: personaOverrides }),
    openclawConfig: undefined,
    vectorStore: { isDegraded: () => false } as unknown as IMemoryStore,
    logger: {
      debug: (m: string) => lines.debug.push(m),
      info: (m: string) => lines.info.push(m),
      warn: (m: string) => lines.warn.push(m),
      error: (m: string) => lines.error.push(m),
    },
    instanceId: "default",
    llmRunner: { run: async () => "" } as never,
    cursorStore,
  });
  const mirrors: string[] = [];
  const run = async (cursor?: string): Promise<L2RunnerResult> => {
    const result = await runner(SESSION, cursor, {
      onCursorAdvanced: (advanced) => {
        mirrors.push(advanced);
        events.push(`mirror:${advanced}`);
      },
    });
    if (!result) throw new Error("runner returned void");
    return result;
  };
  return { run, mirrors, lines };
}

beforeEach(() => {
  extractScript.length = 0;
  extractCalls.length = 0;
  extractorOpts.length = 0;
  metricCalls.length = 0;
  queryCalls.length = 0;
  store.records = [];
  events.length = 0;
});

describe("createL2Runner — chunk loop", () => {
  it("slices the backlog into chunks of l2MaxRecordsPerChunk, one fresh extractor per chunk, booking + mirroring the cursor after each", async () => {
    seed(45);
    extractScript.push(ok, ok, ok);
    const { cursorStore } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const result = await h.run();

    expect(extractCalls.map(ids)).toEqual([range(0, 19), range(20, 39), range(40, 44)]);
    // Durable booking first, mirror second — never the other way round.
    expect(events).toEqual([`advance:${at(19)}`, `mirror:${at(19)}`, `advance:${at(39)}`, `mirror:${at(39)}`, `advance:${at(44)}`, `mirror:${at(44)}`]);
    expect(h.mirrors).toEqual([at(19), at(39), at(44)]);
    expect(result).toMatchObject({ latestCursor: at(44), hasMore: false, processed: 45 });
    expect(result).not.toHaveProperty("held");
    expect(result).not.toHaveProperty("skipped");
    // One read for the whole run; the profile key narrows by identity tuple.
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]).toMatchObject({ teamId: "t1", agentId: "a1", sessionId: "20261025_172801_094d1579" });
    expect(queryCalls[0]?.updatedAfter).toBeUndefined();
  });

  it("stops at l2MaxChunksPerRun with hasMore; the next run resumes exactly past the booked cursor (zero overlap, zero loss)", async () => {
    seed(128);
    extractScript.push(ok, ok, ok);
    const { cursorStore, advances } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const first = await h.run();
    expect(first).toMatchObject({ latestCursor: at(59), hasMore: true, processed: 60 });
    expect(extractCalls.map(ids)).toEqual([range(0, 19), range(20, 39), range(40, 59)]);

    extractScript.push(ok, ok, ok);
    const second = await h.run(first.latestCursor);
    expect(queryCalls[1]).toMatchObject({ updatedAfter: at(59) });
    expect(extractCalls.slice(3).map(ids)).toEqual([range(60, 79), range(80, 99), range(100, 119)]);
    expect(second).toMatchObject({ latestCursor: at(119), hasMore: true, processed: 60 });

    extractScript.push(ok);
    const third = await h.run(second.latestCursor);
    expect(extractCalls.slice(6).map(ids)).toEqual([range(120, 127)]);
    expect(third).toMatchObject({ latestCursor: at(127), hasMore: false, processed: 8 });
    expect(advances.map(([, c]) => c)).toEqual([at(19), at(39), at(59), at(79), at(99), at(119), at(127)]);
  });

  it("keeps same-updatedAt siblings at the chunk boundary together so the strictly-greater read never skips one", async () => {
    seed(25);
    // r19, r20, r21 share one timestamp: cutting between them would lose r20/r21 forever.
    store.records[19] = record(19, { updatedAt: at(19) });
    store.records[20] = record(20, { updatedAt: at(19) });
    store.records[21] = record(21, { updatedAt: at(19) });
    extractScript.push(ok, ok);
    const { cursorStore, advances } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const result = await h.run();

    expect(extractCalls.map(ids)).toEqual([range(0, 21), range(22, 24)]);
    expect(advances.map(([, c]) => c)).toEqual([at(19), at(24)]);
    expect(result).toMatchObject({ latestCursor: at(24), hasMore: false, processed: 25 });
    const seen = extractCalls.flat().filter(Boolean);
    expect(new Set(seen).size).toBe(25);
  });

  it("a failed chunk holds the cursor at the previous chunk's end; nothing past it is consumed and hasMore is not passed through", async () => {
    seed(45);
    extractScript.push(ok, fail, ok);
    const { cursorStore, advances, holds } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const result = await h.run();

    expect(result).toMatchObject({ held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 20, latestCursor: at(19) });
    expect(result).not.toHaveProperty("hasMore");
    expect(extractCalls.map(ids)).toEqual([range(0, 19), range(20, 39)]);
    expect(advances).toEqual([[SESSION, at(19)]]);
    expect(h.mirrors).toEqual([at(19)]);
    // The hold is pinned to the held chunk's START cursor (= previous chunk's end).
    expect(holds).toEqual([[SESSION, at(19)]]);
    expect(h.lines.warn.some((l) => l.includes("held"))).toBe(true);
  });

  it("the hold streak is pinned to the chunk-start cursor: at maxHolds the chunk is abandoned (cursor advanced past it, ERROR + metric)", async () => {
    seed(45);
    extractScript.push(ok, fail, ok);
    const { cursorStore, advances, holds } = makeCursorStore({ holdStreak: () => L2_HOLD_POLICY.maxHolds });
    const h = makeRunner(cursorStore);

    const result = await h.run();

    // 5 records remain past the abandoned chunk → the caller drains them.
    expect(result).toMatchObject({ abandoned: true, abandonReason: "hold_cap_exceeded", processed: 40, latestCursor: at(39), hasMore: true });
    expect(advances).toEqual([[SESSION, at(19)], [SESSION, at(39)]]);
    expect(holds).toEqual([[SESSION, at(19)]]);
    expect(metricCalls).toEqual([{
      event: "l2_chunk_abandoned",
      data: expect.objectContaining({ sessionKey: SESSION, reason: "hold_cap_exceeded", heldRounds: L2_HOLD_POLICY.maxHolds, records: 20 }),
    }]);
    expect(h.lines.error.some((l) => l.includes("ABANDONED"))).toBe(true);
  });

  it("one hold short of the cap keeps retrying", async () => {
    seed(45);
    extractScript.push(ok, fail);
    const { cursorStore, advances } = makeCursorStore({ holdStreak: () => L2_HOLD_POLICY.maxHolds - 1 });
    const h = makeRunner(cursorStore);

    const result = await h.run();

    expect(result).toMatchObject({ held: true, holdCount: L2_HOLD_POLICY.maxHolds - 1 });
    expect(result).not.toHaveProperty("abandoned");
    expect(advances).toEqual([[SESSION, at(19)]]);
    expect(metricCalls).toEqual([]);
  });

  it("a non-retryable (poison) failure abandons the chunk at once — no hold is recorded", async () => {
    seed(45);
    extractScript.push(poison, ok);
    const { cursorStore, advances, holds } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const result = await h.run();

    expect(result).toMatchObject({ abandoned: true, abandonReason: "non_retryable", processed: 20, latestCursor: at(19), hasMore: true });
    expect(advances).toEqual([[SESSION, at(19)]]);
    expect(holds).toEqual([]);
    expect(metricCalls[0]).toMatchObject({ event: "l2_chunk_abandoned", data: { reason: "non_retryable" } });
  });

  it("a model that returns without writing holds the chunk as no_change and is taken at its word on the noChangeMaxHolds-th time", async () => {
    seed(20);
    extractScript.push(noChange, noChange, noChange);
    const { cursorStore, advances, holds } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const first = await h.run();
    expect(first).toMatchObject({ held: true, holdCount: 1, heldRetryDelayMs: 60_000, processed: 0 });
    expect(holds).toEqual([[SESSION, ""]]);
    expect(advances).toEqual([]);

    const second = await h.run();
    expect(second).toMatchObject({ held: true, holdCount: 2, heldRetryDelayMs: 300_000 });
    expect(holds).toEqual([[SESSION, ""], [SESSION, ""]]);

    const third = await h.run();
    expect(third).toMatchObject({ abandoned: true, abandonReason: "no_change_cap_exceeded", processed: 20, latestCursor: at(19), hasMore: false });
    expect(advances).toEqual([[SESSION, at(19)]]);
    expect(metricCalls).toEqual([{
      event: "l2_chunk_abandoned",
      data: expect.objectContaining({ reason: "no_change_cap_exceeded", heldRounds: 3 }),
    }]);
  });

  it("a cursor booking that fails to persist rejects the run — nothing is mirrored and the next chunk never starts", async () => {
    seed(45);
    extractScript.push(ok, ok, ok);
    const { cursorStore } = makeCursorStore({ advanceFails: true });
    const h = makeRunner(cursorStore);

    await expect(h.run()).rejects.toThrow("disk full");
    expect(h.mirrors).toEqual([]);
    expect(extractCalls).toHaveLength(1);
  });

  it("records written while a run is in flight are picked up by the next run (record-timestamp cursor, not wall clock)", async () => {
    seed(20);
    extractScript.push(
      (memories) => {
        // L1 lands a new record while this chunk's LLM run is still going.
        store.records.push(record(500));
        return ok(memories);
      },
      ok,
    );
    const { cursorStore } = makeCursorStore();
    const h = makeRunner(cursorStore);

    const first = await h.run();
    expect(first).toMatchObject({ latestCursor: at(19), processed: 20, hasMore: false });

    const second = await h.run(first.latestCursor);
    expect(extractCalls.map(ids)).toEqual([range(0, 19), ["r500"]]);
    expect(second).toMatchObject({ latestCursor: at(500), processed: 1, hasMore: false });
  });

  it("a chunk spanning two isolation scopes is consumed as a whole: both groups succeed → one booking; one fails → the whole chunk is held", async () => {
    seed(20);
    for (const i of range(10, 19)) store.records[Number(i.slice(1))] = record(Number(i.slice(1)), { agentId: "a2" });
    extractScript.push(ok, ok);
    const okRun = makeRunner(makeCursorStore().cursorStore);
    const okResult = await okRun.run();
    expect(extractCalls.map(ids)).toEqual([range(0, 9), range(10, 19)]);
    expect(okResult).toMatchObject({ latestCursor: at(19), processed: 20 });

    extractCalls.length = 0;
    extractScript.push(ok, fail);
    const failed = makeCursorStore();
    const heldResult = await makeRunner(failed.cursorStore).run();
    expect(heldResult).toMatchObject({ held: true, processed: 0 });
    expect(failed.advances).toEqual([]);
    expect(failed.holds).toEqual([[SESSION, ""]]);
  });

  it("no eligible records → skipped: no extractor, no booking", async () => {
    const { cursorStore, advances } = makeCursorStore();
    const h = makeRunner(cursorStore);

    expect(await h.run()).toEqual({ skipped: true });
    expect(extractCalls).toEqual([]);
    expect(advances).toEqual([]);
  });

  it("a non-positive or missing chunk size disables chunking (whole backlog in one extraction)", async () => {
    seed(25);
    extractScript.push(ok);
    const { cursorStore } = makeCursorStore();
    const h = makeRunner(cursorStore, { l2MaxRecordsPerChunk: 0 });

    const result = await h.run();
    expect(extractCalls.map(ids)).toEqual([range(0, 24)]);
    expect(result).toMatchObject({ processed: 25, hasMore: false });
  });

  it("the unbound default cursorStore gives up on a failing chunk at once instead of retrying it forever (2026-11-30 review Minor)", async () => {
    // The stub's hold() returning 1 forever means the streak never reaches any
    // cap — a caller that forgot to bind a durable store would retry a poison
    // chunk every 60s forever, never abandoning. The stub must fail safe.
    seed(20);
    extractScript.push(fail);
    const h = makeRunner(undefined as unknown as L2CursorStore);

    const result = await h.run();
    expect(result).toMatchObject({ abandoned: true, abandonReason: "hold_cap_exceeded" });
  });

  it("a mixed failure (one poison scope, one retryable) abandons the chunk at once — retrying cannot get past the poison scope (2026-11-30 review Minor)", async () => {
    seed(20);
    for (const i of range(10, 19)) store.records[Number(i.slice(1))] = record(Number(i.slice(1)), { agentId: "a2" });
    extractScript.push(poison, fail);
    const { cursorStore } = makeCursorStore();

    const result = await makeRunner(cursorStore).run();
    expect(result).toMatchObject({ abandoned: true, abandonReason: "non_retryable", processed: 20 });
  });
});

describe("createL2Runner — scene size governance wiring (2026-11-29 L2 chunking, D6)", () => {
  it("hands persona.sceneMaxChars / sceneCondenseTargetChars (defaults 6000 / 2500) to every extractor", async () => {
    seed(45);
    extractScript.push(ok, ok, ok);
    const h = makeRunner(makeCursorStore().cursorStore);

    await h.run();

    expect(extractorOpts).toHaveLength(3);
    for (const opts of extractorOpts) {
      expect(opts).toMatchObject({ sceneMaxChars: 6000, sceneCondenseTargetChars: 2500 });
    }
  });

  it("honors config overrides; 0 turns governance off at the extractor", async () => {
    seed(5);
    extractScript.push(ok);
    const h = makeRunner(makeCursorStore().cursorStore, {}, { sceneMaxChars: 0, sceneCondenseTargetChars: 1234 });

    await h.run();

    expect(extractorOpts).toHaveLength(1);
    expect(extractorOpts[0]).toMatchObject({ sceneMaxChars: 0, sceneCondenseTargetChars: 1234 });
  });
});
