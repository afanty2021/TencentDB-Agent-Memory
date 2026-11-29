/**
 * L1 游标守卫钉（2026-11-28 LKEAP 限速丢档战役）。
 *
 * 契约：pipeline-factory 的 L1 runner 在**任一 group 抽取失败**
 * （extractL1Memories 返回 success:false）时，**不得**调用
 * checkpoint.markL1ExtractionComplete —— 该调用单调推进游标，而下一轮 L0
 * 查询是 `> cursor` 严格推进，游标越过失败批次 = 该批对话的 L1 档案永久丢失。
 * 守卫落在此处而非 l1-extractor 的 throw（实测否决，见
 * l1-extractor-llmerror.test.ts 头注）。
 *
 * mock：extractL1Memories / memory-prompt resolver / CheckpointManager 类。
 * 真跑 runner 闭包的 L0 拉取 → group 循环 → 守卫判定 → 游标推进路径。
 */
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { markCalls, extractStub } = vi.hoisted(() => ({
  markCalls: [] as Array<{ sessionKey: string; totalStored: number; maxRecordedAtMs?: number; lastSceneName?: string }>,
  extractStub: vi.fn(),
}));

vi.mock("../../core/record/l1-extractor.js", () => ({
  extractL1Memories: extractStub,
}));

vi.mock("../../core/memory-prompt/resolver.js", () => ({
  resolveMemoryPrompts: async () => new Map(),
  memoryPromptResolveKey: () => "l1",
}));

vi.mock("../checkpoint.js", () => ({
  CheckpointManager: class {
    async read(): Promise<Record<string, unknown>> {
      return {};
    }
    getRunnerState(_cp: Record<string, unknown>, _sessionKey: string) {
      return { last_l1_cursor: 0 };
    }
    async markL1ExtractionComplete(
      sessionKey: string,
      totalStored: number,
      maxRecordedAtMs?: number,
      lastSceneName?: string,
    ): Promise<void> {
      markCalls.push({ sessionKey, totalStored, maxRecordedAtMs, lastSceneName });
    }
  },
}));

import { createL1Runner } from "../pipeline-factory.js";
import { parseConfig } from "../../config.js";
import type { IMemoryStore } from "../../core/store/types.js";

function makeStore() {
  return {
    isDegraded: () => false,
    queryL0GroupedBySessionId: async () => [
      {
        sessionId: "s1",
        teamId: "t1",
        taskId: "tk1",
        userId: "u1",
        agentId: "a1",
        messages: [
          {
            id: "m1",
            role: "user",
            content: "hello, this is a plain teaching question long enough to pass the L1 quality gate",
            timestamp: 1_700_000_000_000,
            recordedAtMs: 1_700_000_000_000,
          },
        ],
      },
    ],
  } as unknown as IMemoryStore;
}

function makeRunner() {
  return createL1Runner({
    pluginDataDir: path.join(os.tmpdir(), "tdai-l1-guard"),
    cfg: parseConfig({}),
    openclawConfig: undefined,
    vectorStore: makeStore(),
    embeddingService: undefined,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    getInstanceId: () => undefined,
    // Runner entry gate requires a config or an llmRunner; the actual LLM call
    // happens inside the mocked extractL1Memories.
    llmRunner: { run: async () => "unused" },
  });
}

beforeEach(() => {
  markCalls.length = 0;
  extractStub.mockReset();
});

describe("pipeline-factory L1 cursor guard", () => {
  it("failed group → checkpoint cursor NOT advanced (batch stays eligible for re-extraction)", async () => {
    extractStub.mockResolvedValue({
      success: false,
      extractedCount: 0,
      storedCount: 0,
      records: [],
      sceneNames: [],
    });
    const runner = makeRunner();

    const result = await runner({ sessionKey: "sess-guard-fail" });

    expect(result.processedCount).toBe(1);
    expect(markCalls).toHaveLength(0);
  });

  it("all groups succeed → cursor advanced exactly once (positive control)", async () => {
    extractStub.mockResolvedValue({
      success: true,
      extractedCount: 1,
      storedCount: 1,
      records: [],
      sceneNames: ["scene-1"],
      lastSceneName: "scene-1",
    });
    const runner = makeRunner();

    const result = await runner({ sessionKey: "sess-guard-ok" });

    expect(result.storedCount).toBe(1);
    expect(markCalls).toHaveLength(1);
    expect(markCalls[0]).toMatchObject({
      sessionKey: "sess-guard-ok",
      totalStored: 1,
      lastSceneName: "scene-1",
    });
  });
});
